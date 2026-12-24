// A render_template subscription is long-lived: Home Assistant tracks the entities the
// template uses and pushes a new result whenever its output changes. The card therefore
// keeps exactly one subscription, closes it when it leaves the page, and opens it again
// itself after a reconnect (it does not rely on the automatic re-subscription of the
// websocket library).

// `entities` and `always_update` ask for a render that Home Assistant would not push by
// itself (or only later, see README): the subscription is then replaced, at most once
// per this interval.
const FORCED_REFRESH_INTERVAL_MS = 1000;
// A subscription that Home Assistant rejected is tried again after this delay, not on
// every state change.
const RETRY_DELAY_MS = 30000;

// Paced rendering. Home Assistant renders a template again for every state change of
// every entity it uses. A template built on entities that change all the time (a power
// meter updating a dozen sensors every second) is rendered and sent many times a second,
// mostly for intermediate states. When more than BURST_RESULTS results arrive within
// BURST_WINDOW_MS, the card closes its subscription and asks for a single render every
// PACED_INTERVAL_MS instead, and for none while the browser tab is hidden. It goes back
// to a live subscription once the output stayed the same PACED_UNCHANGED_LIMIT times in
// a row.
const BURST_RESULTS = 4;
const BURST_WINDOW_MS = 4000;
const PACED_INTERVAL_MS = 2000;
const PACED_UNCHANGED_LIMIT = 15;
// A paced request still unanswered after this long on an open connection means that the
// template stopped rendering (Home Assistant accepts a subscription for a failing
// template and stays silent): the card goes back to a live subscription, which sends
// nothing while the template is silent and delivers as soon as it renders again.
const PACED_REQUEST_TIMEOUT_MS = 15000;

const closeSubscription = (unsubscribePromise) => unsubscribePromise
    .then((unsubscribe) => typeof unsubscribe === "function" ? unsubscribe() : undefined)
    .catch(() => {});

// A template result is not always a string (a list, a dict, a number).
const sameResult = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

class HtmlTemplateCard extends HTMLElement {
    static get properties() {
        return {
            _config: {},
            _hass: {},
        };
    }

    set hass(hass) {
        const oldHass = this._hass;
        this._hass = hass;
        if (this._config && this._hass && !this._entities) {
            this.calculateEntites();
        }
        if (this.shouldUpdate(oldHass) || this.subscriptionMissing()) {
            this.processAndRender(this.refreshRequested(oldHass));
        }
    }

    // `always_update` is set, or an entity listed in `entities` changed.
    refreshRequested(oldHass) {
        if (!oldHass) {
            return false;
        }
        if (this._config.always_update) {
            return true;
        }
        const entities = Array.isArray(this._config.entities) ? this._config.entities : [];
        return entities.some((entity) => oldHass.states[entity] !== this._hass.states[entity]);
    }

    // The card is on the page but has neither a subscription nor paced rendering, e.g.
    // the last subscription was rejected.
    subscriptionMissing() {
        return !this._config.do_not_parse && this.isConnected && !this._subscription
            && !this._pacing && Date.now() >= (this._retryAt || 0);
    }

    shouldUpdate(oldHass) {
        if (oldHass && this._entities && !this._config.always_update) {
            let should = false;
            this._entities.forEach(entity => {
                const before = oldHass.states[entity];
                const after = this._hass.states[entity];
                should = should || before !== after
                    || (before && before.attributes) !== (after && after.attributes);
            });
            return should;
        }
        return true;
    }

    setConfig(config) {
        if (!config.content) {
            throw new Error("You need to define 'content' in your configuration.")
        }
        this._config = config;
        this._entities = undefined;
        this._retryAt = 0;
        if (this._config && this._hass && !this._entities) {
            this.calculateEntites();
        }
        if (this._rootElement) {
            this._rootElement.remove();
        }
        if (!this._config.picture_elements_mode) {
            let haCard = document.createElement("ha-card");
            haCard.style.padding = "16px";
            this._rootElement = haCard;
        } else {
            this._rootElement = document.createElement("div");
        }
        // A new configuration on a card that is already displayed (card editor): start
        // again, so that the new root element gets its content.
        this.unsubscribe();
        this.stopPacing();
        if (this._hass) {
            this.processAndRender();
        }
    }

    calculateEntites() {
        this._entities = [];
        if (this._config.entities && Array.isArray(this._config.entities)) {
            for (const entity in this._config.entities) {
                this._entities.push(this._config.entities[entity]);
            }
        }
        for (const entity in this._hass.states) {
            if (this._config.content.includes(entity)) {
                this._entities.push(this._hass.states[entity].entity_id);
            }
        }
    }

    connectedCallback() {
        if (this._config && this._hass) {
            this.processAndRender();
        }
    }

    disconnectedCallback() {
        this.unsubscribe();
        this.stopPacing();
        this.unwatchConnection();
    }

    // Follow the websocket connection: when it is lost, Home Assistant has dropped the
    // subscription; when it is back, the card subscribes again.
    watchConnection(connection) {
        if (this._watchedConnection === connection) {
            return;
        }
        this.unwatchConnection();
        this._watchedConnection = connection;
        this._onDisconnected = () => this.forgetSubscription();
        this._onReady = () => {
            try {
                this.forgetSubscription();
                if (this._config && this._hass && this.isConnected) {
                    this.processAndRender();
                }
            } catch (err) {
                // an exception here must not disturb the reconnect of the websocket library
                console.error("html-template-card: could not subscribe after reconnect", err);
            }
        };
        connection.addEventListener("disconnected", this._onDisconnected);
        connection.addEventListener("ready", this._onReady);
    }

    unwatchConnection() {
        if (this._watchedConnection) {
            this._watchedConnection.removeEventListener("disconnected", this._onDisconnected);
            this._watchedConnection.removeEventListener("ready", this._onReady);
            this._watchedConnection = undefined;
        }
    }

    // The connection was lost: there is nothing left to close on the server.
    forgetSubscription() {
        this.cancelRefresh();
        if (this._subscription) {
            this._subscription.active = false;
            this._subscription = undefined;
        }
        if (this._pacing && this._pacing.request) {
            this._pacing.request.done = true;
            this._pacing.request = undefined;
        }
    }

    subscribe(content, refresh = false) {
        if (!this.isConnected) {
            return; // not on the page (yet): connectedCallback() subscribes
        }
        const connection = this._hass.connection;
        this.watchConnection(connection);
        if (connection.connected === false) {
            return; // the "ready" event subscribes
        }
        if (this._pacing) {
            if (this._pacing.content === content && this._pacing.connection === connection) {
                return; // paced rendering is running for this template
            }
            this.stopPacing();
        }
        const current = this._subscription;
        if (current && current.content === content && current.connection === connection) {
            if (!refresh) {
                return; // already subscribed: Home Assistant pushes the new results
            }
            const wait = FORCED_REFRESH_INTERVAL_MS - (Date.now() - current.since);
            if (wait > 0) {
                this.refreshLater(wait); // too soon after the last request
                return;
            }
        }
        if (!current && Date.now() < (this._retryAt || 0)) {
            return; // rejected a moment ago
        }
        this.unsubscribe();
        const subscription = {content, connection, active: true, since: Date.now()};
        subscription.unsubscribePromise = connection.subscribeMessage(
            (msg) => {
                if (!subscription.active) {
                    return;
                }
                this.render(msg.result);
                const now = Date.now();
                this._recentResults = (this._recentResults || []).filter((at) => now - at < BURST_WINDOW_MS);
                this._recentResults.push(now);
                if (this._recentResults.length > BURST_RESULTS) {
                    this.startPacing(content, connection);
                }
            },
            {type: "render_template", template: content},
            {resubscribe: false}
        );
        subscription.unsubscribePromise.catch((err) => {
            // A template error does not end up here: Home Assistant accepts the
            // subscription and sends a result once the template renders.
            console.error("html-template-card: template subscription rejected", err);
            if (this._subscription === subscription) {
                this._subscription = undefined;
                this._retryAt = Date.now() + RETRY_DELAY_MS;
            }
        });
        this._subscription = subscription;
    }

    // A refresh asked for too soon is not dropped: it is done once the interval is over.
    refreshLater(wait) {
        if (this._refreshTimer) {
            return;
        }
        this._refreshTimer = setTimeout(() => {
            this._refreshTimer = undefined;
            if (this._config && this._hass) {
                this.processAndRender(true);
            }
        }, wait);
    }

    cancelRefresh() {
        clearTimeout(this._refreshTimer);
        this._refreshTimer = undefined;
    }

    unsubscribe() {
        this.cancelRefresh();
        const subscription = this._subscription;
        this._subscription = undefined;
        if (subscription) {
            subscription.active = false;
            closeSubscription(subscription.unsubscribePromise);
        }
    }

    startPacing(content, connection) {
        this.unsubscribe();
        this.stopPacing();
        const pacing = {content, connection, unchanged: 0, request: undefined};
        pacing.timer = setInterval(() => this.requestRender(pacing), PACED_INTERVAL_MS);
        this._pacing = pacing;
    }

    stopPacing() {
        const pacing = this._pacing;
        this._pacing = undefined;
        this._recentResults = [];
        if (pacing) {
            clearInterval(pacing.timer);
            this.dropRequest(pacing);
        }
    }

    dropRequest(pacing) {
        const request = pacing.request;
        pacing.request = undefined;
        if (request && !request.done) {
            request.done = true;
            closeSubscription(request.unsubscribePromise);
        }
    }

    // One paced render: subscribe, take the first result, unsubscribe. At most one
    // request is pending at a time.
    requestRender(pacing) {
        if (this._pacing !== pacing) {
            clearInterval(pacing.timer);
            return;
        }
        if (!this.isConnected) {
            this.stopPacing();
            return;
        }
        if (document.visibilityState === "hidden" || pacing.connection.connected === false) {
            return; // nothing to show, or nobody to ask
        }
        if (pacing.request) {
            if (Date.now() - pacing.request.sentAt < PACED_REQUEST_TIMEOUT_MS) {
                return; // still waiting for the answer
            }
            this.stopPacing();
            this.subscribe(pacing.content); // the template went silent: back to live
            return;
        }
        const request = {done: false, sentAt: Date.now()};
        pacing.request = request;
        request.unsubscribePromise = pacing.connection.subscribeMessage(
            (msg) => {
                if (request.done) {
                    return;
                }
                request.done = true;
                closeSubscription(request.unsubscribePromise);
                if (this._pacing !== pacing || pacing.request !== request) {
                    return;
                }
                pacing.request = undefined;
                if (sameResult(msg.result, this._lastResult)) {
                    pacing.unchanged++;
                    if (pacing.unchanged >= PACED_UNCHANGED_LIMIT) {
                        this.stopPacing();
                        this.subscribe(pacing.content); // quiet again: back to live
                    }
                } else {
                    pacing.unchanged = 0;
                    this.render(msg.result);
                }
            },
            {type: "render_template", template: pacing.content},
            {resubscribe: false}
        );
        request.unsubscribePromise.catch((err) => {
            console.error("html-template-card: template subscription rejected", err);
            request.done = true;
            if (this._pacing === pacing && pacing.request === request) {
                this.stopPacing();
                this._retryAt = Date.now() + RETRY_DELAY_MS;
            }
        });
    }

    processAndRender(refresh = false) {
        let content = this._config.content;
        if (!this._config.ignore_line_breaks) {
            content = content.replace(/\r?\n|\r/g, "</br>");
        }
        if (!this._config.do_not_parse) {
            this.subscribe(content, refresh);
        } else {
            this.unsubscribe();
            this.stopPacing();
            this.render(content);
        }
        if (this._rootElement.parentNode !== this) {
            this.appendChild(this._rootElement);
        }
    }

    render(content) {
        this._lastResult = content;
        let header = ``;
        if (this._config.title) {
            header = `<div class="card-header" style="padding: 8px 0 16px 0;"><div class="name">${this._config.title}</div></div>`;
        }
        this._rootElement.innerHTML = this._config.picture_elements_mode
            ? content
            : `${header}<div>${content}</div>`;
    }

    getCardSize() {
        return 1;
    }
}

customElements.define('html-template-card', HtmlTemplateCard);