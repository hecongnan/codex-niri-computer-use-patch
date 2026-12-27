// Shared by all connections in one host. Keep a FIFO per window, allowing up
// to four different windows at once. An app launch uses a separate lane.
const lanes = new Map();
const waiting = [];
let active = 0;
function pump() {
  while (active < 4 && waiting.length) {
    const key = waiting.shift();
    const jobs = lanes.get(key);
    const job = jobs[0];
    active++;
    Promise.resolve()
      .then(job.run)
      .then(job.resolve, job.reject)
      .finally(() => {
        active--;
        jobs.shift();
        if (jobs.length) waiting.push(key);
        else lanes.delete(key);
        pump();
      });
  }
}
export function schedule(key, run) {
  return new Promise((resolve, reject) => {
    if (!lanes.has(key)) {
      lanes.set(key, []);
      waiting.push(key);
    }
    const jobs = lanes.get(key);
    if (jobs.length >= 64) return reject(Error('Window queue full'));
    jobs.push({ run, resolve, reject });
    pump();
  });
}
