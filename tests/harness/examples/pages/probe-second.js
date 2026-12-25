// Second script of probe.html: a function the first script could not see while it ran
function probeSecond() {
    return "second";
}
probeLog.push("second: first's let is shared (" + Array.isArray(probeLog) + ")");
