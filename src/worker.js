// Routing runs off the main thread so dragging never stutters.
// One search per origin, out to MAX_MIN. Dragging only changes a threshold
// on the result, so it never triggers a new search.
import { parseGraph, buildIndex, nearestNode, dijkstra, metres } from "./graph.js";
import { WALK_SPEED, MAX_ONE_WAY_MIN } from "./config.js";

let graph, index;

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "init") {
    graph = parseGraph(msg.buffer);
    index = buildIndex(graph);
    self.postMessage({ type: "ready", n: graph.n });
    return;
  }
  if (msg.type === "origin") {
    const t0 = performance.now();
    const { node, distance } = nearestNode(graph, index, msg.lon, msg.lat);
    if (node < 0 || distance > 400) {
      self.postMessage({ type: "outside", id: msg.id });
      return;
    }
    const startCost = distance / WALK_SPEED;
    const { dist, pred, nice, rough, settled } = dijkstra(graph, node, MAX_ONE_WAY_MIN * 60, startCost);
    const ms = performance.now() - t0;
    self.postMessage(
      {
        type: "reach",
        id: msg.id,
        node,
        snap: [graph.coords[2 * node], graph.coords[2 * node + 1]],
        snapDistance: distance,
        dist,
        pred,
        nice,
        rough,
        settled,
        ms,
      },
      [dist.buffer, pred.buffer, nice.buffer, rough.buffer],
    );
  }
};

export { metres };
