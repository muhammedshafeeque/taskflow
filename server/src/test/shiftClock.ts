/**
 * AUT-420: run the server tests as if it were later. With TEST_CLOCK_SHIFT_DAYS set (the "Tests a year ahead"
 * workflow uses 365), the clock starts that many days ahead and keeps running; timers are left real, so the database
 * and HTTP tests work as usual. A test that writes a fixed date it means to be "in the future" fails here first,
 * long before the real date passes.
 */
const days = Number(process.env.TEST_CLOCK_SHIFT_DAYS || 0);
if (days) {
  jest.useFakeTimers({
    now: Date.now() + days * 86_400_000,
    // The clock moves on a millisecond at a time, as the real one does, so records made one after another keep their order.
    advanceTimers: 1,
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
  });
  // The fake Date is called "ClockDate", and Mongoose finds a schema's type by its name, so `[Date]` would lose its
  // type. Give it the real name.
  Object.defineProperty(Date, 'name', { value: 'Date' });
}
