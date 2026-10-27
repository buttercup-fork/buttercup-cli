import { stopDaemon } from "./app.js";

let __timer: NodeJS.Timeout | undefined,
    __timerDelay = 0;

function onTimerExpire() {
    void stopDaemon();
}

export function renewTimer() {
    clearTimeout(__timer);
    __timer = setTimeout(onTimerExpire, __timerDelay);
}

export function startShutdownTimer(delayMS: number) {
    __timerDelay = delayMS;
    __timer = setTimeout(onTimerExpire, __timerDelay);
}

export function stopTimer() {
    clearTimeout(__timer);
}
