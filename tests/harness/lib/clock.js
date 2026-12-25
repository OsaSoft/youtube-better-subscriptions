/**
 * The world's virtual clock and task queue.
 *
 * Time only moves in advance(). Everything that happens "later" in a browser is one of two things
 * here:
 * - a timer of a context (setTimeout, setInterval, requestAnimationFrame), due at a virtual time;
 * - a task: a storage answer, a change event, a message. Tasks run in the order they were queued,
 *   one at a time, each followed by a full microtask checkpoint, like tasks of a browser event loop.
 *
 * settle() runs tasks until none is left, without moving time. advance(ms) moves time forward,
 * running every timer that comes due in time order and settling before and after each.
 */

// Node's own, taken before anything can replace the globals: the only real waiting the harness does
const { setImmediate: realSetImmediate } = require('timers');

// Lets every pending microtask (and the microtasks they queue) run
function microtasks() {
    return new Promise(resolve => realSetImmediate(resolve));
}

// Tasks one settle() may run before it gives up: a loop that keeps queueing work never settles
const MAX_TASKS_PER_SETTLE = 100000;
// Timers one advance() may run before it gives up
const MAX_TIMERS_PER_ADVANCE = 1000000;
// As in browsers: a timer set from a timer nested this deep waits at least 4 ms
const NESTING_CLAMP_LEVEL = 5;
const NESTING_CLAMP_MS = 4;

function createClock({ now }) {
    let currentTime = now;
    let nextTimerId = 1;
    let sequence = 0;
    const timers = new Map(); // id -> {id, time, seq, callback, args, interval, owner}
    const tasks = []; // {run, label, owner}
    let busy = false;
    // nesting level of the timer whose callback is running, 0 outside timers
    let runningLevel = 0;

    function addTimer(owner, kind, callback, delay, args, interval) {
        if (typeof callback !== 'function') {
            // browsers evaluate strings; the extension's CSP forbids it and nothing shipped does it
            throw new TypeError('The harness clock takes functions only, not ' + typeof callback);
        }
        if (owner && owner.closed) {
            // a page that is gone sets no timers
            return 0;
        }
        delay = Number(delay);
        if (!Number.isFinite(delay) || delay < 0) {
            delay = 0;
        }
        const level = runningLevel + 1;
        if (level > NESTING_CLAMP_LEVEL && delay < NESTING_CLAMP_MS) {
            delay = NESTING_CLAMP_MS;
        }
        const id = nextTimerId++;
        timers.set(id, {
            id, kind, time: currentTime + delay, seq: sequence++, callback, args, level,
            interval: interval ? Math.max(delay, 1) : null, owner,
        });
        return id;
    }

    function nextTimer(limit) {
        let next = null;
        for (const timer of timers.values()) {
            if (timer.time <= limit && (!next || timer.time < next.time || (timer.time === next.time && timer.seq < next.seq))) {
                next = timer;
            }
        }
        return next;
    }

    function runGuarded(owner, where, fn) {
        try {
            fn();
        } catch (error) {
            if (owner && owner.reportError) {
                owner.reportError('uncaught', error, where);
            } else {
                throw error;
            }
        }
    }

    function queueTask(owner, label, run) {
        tasks.push({ owner, label, run });
    }

    async function settle() {
        if (busy) {
            throw new Error('settle() or advance() called while another one is running: await the first');
        }
        busy = true;
        try {
            await drain();
        } finally {
            busy = false;
        }
    }

    async function drain() {
        await microtasks();
        let count = 0;
        while (tasks.length > 0) {
            if (++count > MAX_TASKS_PER_SETTLE) {
                throw new Error('The world does not settle: ' + MAX_TASKS_PER_SETTLE + ' tasks ran and more are queued (last: ' + tasks[0].label + ')');
            }
            const task = tasks.shift();
            if (!task.owner || !task.owner.closed) {
                runGuarded(task.owner, task.label, task.run);
            }
            await microtasks();
        }
    }

    async function advance(ms) {
        if (!Number.isFinite(ms) || ms < 0) {
            throw new RangeError('advance() takes a finite number of milliseconds >= 0');
        }
        if (busy) {
            throw new Error('settle() or advance() called while another one is running: await the first');
        }
        busy = true;
        try {
            const target = currentTime + ms;
            await drain();
            for (let count = 0; ; count++) {
                const timer = nextTimer(target);
                if (!timer) {
                    break;
                }
                if (count >= MAX_TIMERS_PER_ADVANCE) {
                    throw new Error('advance() ran ' + MAX_TIMERS_PER_ADVANCE + ' timers and more are due: a timer loop?');
                }
                currentTime = Math.max(currentTime, timer.time);
                if (timer.interval === null) {
                    timers.delete(timer.id);
                } else {
                    // each run of an interval is nested one deeper, so a fast one is slowed too
                    timer.level++;
                    const wait = timer.level > NESTING_CLAMP_LEVEL ? Math.max(timer.interval, NESTING_CLAMP_MS) : timer.interval;
                    timer.time = currentTime + wait;
                    timer.seq = sequence++;
                }
                if (!timer.owner || !timer.owner.closed) {
                    runningLevel = timer.level;
                    try {
                        // `this` is the context's global, as in a browser
                        runGuarded(timer.owner, 'timer', () => timer.callback.apply(timer.owner ? timer.owner.global : undefined, timer.args));
                        // the callback's promise reactions belong to the same timer
                        await microtasks();
                    } finally {
                        runningLevel = 0;
                    }
                }
                await drain();
            }
            currentTime = target;
        } finally {
            busy = false;
        }
    }

    // The timer functions of one context. `owner` gets reportError(kind, error, where) and may set
    // `closed`, after which none of its timers or tasks run.
    function timersFor(owner) {
        const start = currentTime;
        // a context cancels its own timers only; frames have ids of their own kind
        const cancel = kind => id => {
            const timer = timers.get(id);
            if (timer && timer.owner === owner && timer.kind === kind) {
                timers.delete(id);
            }
        };
        return {
            setTimeout: (callback, delay, ...args) => addTimer(owner, 'timer', callback, delay, args, false),
            setInterval: (callback, delay, ...args) => addTimer(owner, 'timer', callback, delay, args, true),
            clearTimeout: cancel('timer'),
            clearInterval: cancel('timer'),
            // a frame every 16 ms of virtual time
            requestAnimationFrame: callback => addTimer(owner, 'frame', () => callback(currentTime - start), 16, [], false),
            cancelAnimationFrame: cancel('frame'),
            performanceNow: () => currentTime - start,
        };
    }

    function dropTimersOf(owner) {
        for (const timer of [...timers.values()]) {
            if (timer.owner === owner) {
                timers.delete(timer.id);
            }
        }
    }

    return {
        now: () => currentTime,
        settle,
        advance,
        queueTask,
        timersFor,
        dropTimersOf,
        // for tests and error messages: what is still due, soonest first
        pendingTimers: () => [...timers.values()]
            .sort((a, b) => a.time - b.time || a.seq - b.seq)
            .map(timer => ({ in: timer.time - currentTime, owner: timer.owner ? timer.owner.name : null, repeats: timer.interval !== null })),
        pendingTasks: () => tasks.map(task => task.label),
    };
}

// Installs Date in a realm so that `new Date()` and Date.now() read the virtual clock. Run inside the
// realm: its Date stays the realm's own (instanceof, JSON, Intl all keep working).
const DATE_SHIM = `(function (clockNow) {
    const RealDate = Date;
    function VirtualDate(...args) {
        if (!new.target) {
            // Date() without new: the current time as text
            return new RealDate(clockNow()).toString();
        }
        return Reflect.construct(RealDate, args.length === 0 ? [clockNow()] : args, new.target);
    }
    // the realm's own prototype: instanceof, toISOString() and friends are untouched
    VirtualDate.prototype = RealDate.prototype;
    VirtualDate.now = () => clockNow();
    VirtualDate.parse = RealDate.parse;
    VirtualDate.UTC = RealDate.UTC;
    Object.defineProperty(VirtualDate, 'name', { value: 'Date' });
    return VirtualDate;
})`;

module.exports = { createClock, microtasks, DATE_SHIM };
