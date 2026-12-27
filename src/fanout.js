import { createClient } from 'redis';
import { readBall } from './store.js';

const batch = 128;

export function createFanout({ store, redisUrl, channel = 'krikbuzz:demo:v1', pollMs = 250, dispatch, metrics }) {
  const highWater = () => store.get('SELECT COALESCE(MAX(id), 0) AS id FROM fanout').id;
  let cursor = highWater();
  let closed = false;
  let scheduled = false;
  let subscribed = false;
  let publisher;
  let subscriber;

  function drain() {
    if (closed) return;
    try {
      const rows = store.all(`SELECT fanout.id, fanout.payload AS event, balls.*
        FROM fanout LEFT JOIN balls ON balls.seq=fanout.ball_seq WHERE fanout.id>? ORDER BY fanout.id LIMIT ?`, cursor, batch);
      for (const row of rows) {
        const event = row.seq ? readBall(row) : JSON.parse(row.event);
        dispatch(event, row.id);
        cursor = row.id;
      }
      if (rows.length === batch && !scheduled) {
        scheduled = true;
        setImmediate(() => {
          scheduled = false;
          drain();
        });
      }
    } catch (error) {
      metrics.increment('fanout_errors_total');
      console.error('Fan-out log read failed', error.message);
    }
  }

  if (redisUrl) {
    const options = {
      url: redisUrl,
      disableOfflineQueue: true,
      socket: { connectTimeout: 1500, reconnectStrategy: attempts => Math.min(100 + attempts * 100, 2000) }
    };
    publisher = createClient(options);
    subscriber = publisher.duplicate();
    for (const client of [publisher, subscriber]) {
      client.on('error', () => metrics.increment('redis_connection_errors_total'));
    }
    subscriber.on('reconnecting', () => { subscribed = false; });
    function onNotice() {
      metrics.increment('redis_notifications_total');
      drain();
    }
    subscriber.on('ready', () => {
      subscriber.subscribe(channel, onNotice).then(() => {
        subscribed = true;
        drain();
      }).catch(() => metrics.increment('redis_subscribe_errors_total'));
    });
    publisher.connect().catch(() => metrics.increment('redis_connect_errors_total'));
    subscriber.connect().catch(() => metrics.increment('redis_connect_errors_total'));
  }

  const poll = setInterval(drain, pollMs).unref();
  return {
    highWater,
    ready: () => Boolean(publisher?.isReady && subscriber?.isReady && subscribed),
    lag: () => highWater() - cursor,
    append(event) {
      if (event.type === 'ball') store.run('INSERT INTO fanout (ball_seq) VALUES (?)', event.seq);
      else store.run('INSERT INTO fanout (payload) VALUES (?)', JSON.stringify(event));
    },
    notify() {
      drain();
      if (publisher?.isReady) publisher.publish(channel, 'commit').then(() => {
        metrics.increment('redis_published_total');
      }).catch(() => metrics.increment('redis_publish_errors_total'));
    },
    close() {
      closed = true;
      clearInterval(poll);
      for (const client of [publisher, subscriber]) if (client?.isOpen) client.destroy();
    }
  };
}
