# Monitor SDK for Node apps

`monitor-node.js` is a single file with no dependencies for Node 18+ apps that use Express and Mongoose
(AUT-425). Copy it into the app and:

```js
const monitor = require('./monitor-node');
monitor.init({ url: process.env.MONITOR_URL, key: process.env.MONITOR_KEY, release: process.env.APP_VERSION, mongoose: require('mongoose') });
app.use(monitor.requestHandler()); // before the routes
// … routes …
app.use(monitor.errorHandler());   // after the routes
```

Requests slower than 500 ms (change with `slowMs`) or that fail are sent as transactions with their spans:
each Mongoose query, aggregate and save, each outgoing `fetch`, and any block wrapped in
`await monitor.span('Render PDF', async () => …)`. The Performance page then shows p50 and p95 per endpoint, the
span type that takes the most time, and the waterfall of each slow request. Query filters are sent as key names
only, never their values.
