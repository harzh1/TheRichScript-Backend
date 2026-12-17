// Notifications contain no data. Always re-read from PostgreSQL after commit.
// A bounded timeout also observes expiry and writes handled by other replicas.
const subscriptions = new Map();
let total = 0;
export function notify(userId) {
    for (const wake of subscriptions.get(userId) || []) wake();
}
export function subscribe(userId,res) {
    const listeners = subscriptions.get(userId) || new Set();
    if (listeners.size >= 5 || total >= 2000 || res.destroyed) return null;
    let finish;
    const ready = new Promise(resolve => { finish = resolve; });
    function close() {
        if (!listeners.delete(close)) return;
        total--;
        clearTimeout(timer);
        res.off('close',close);
        if (!listeners.size) subscriptions.delete(userId);
        finish();
    }
    const timer = setTimeout(close,18000);
    total++;
    subscriptions.set(userId,listeners);
    listeners.add(close);
    res.once('close',close);
    return {ready,close};
}
