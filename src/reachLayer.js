// MapLibre custom WebGL2 layer that draws every street once and lets the GPU
// decide what is reachable. Each fragment works out its exact walking time as
// min(cost[u] + along, cost[v] + (len - along)), so a street that is reached
// from both ends, or only partly, is drawn correctly. Dragging only changes
// one uniform (u_budget): no geometry rebuild, no new search.

const VS = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_width;
in vec2 a_pos;     // this end, mercator relative to centre
in vec2 a_other;   // other end
in float a_side;   // +1 / -1 across the line
in float a_t;      // 0 at u, 1 at v
in float a_len;    // seconds along the segment
in vec2 a_cost;    // cost at u, cost at v (same on all 4 corners)
out float v_t;
out float v_side;
out float v_len;
out vec2 v_cost;
void main() {
  vec4 p = u_matrix * vec4(a_pos, 0.0, 1.0);
  vec4 o = u_matrix * vec4(a_other, 0.0, 1.0);
  vec2 half_vp = u_viewport * 0.5;
  vec2 ps = p.xy / p.w * half_vp;
  vec2 os = o.xy / o.w * half_vp;
  vec2 d = os - ps;
  float l = length(d);
  vec2 dir = l > 1e-6 ? d / l : vec2(1.0, 0.0);
  // dir points to the other end, so it flips at v; undo that for the normal
  float endSign = a_t < 0.5 ? 1.0 : -1.0;
  vec2 nrm = vec2(-dir.y, dir.x) * endSign;
  // extend slightly along the line so joints overlap
  vec2 offset = nrm * a_side * u_width * 0.5 - dir * u_width * 0.35;
  p.xy += offset / half_vp * p.w;
  gl_Position = p;
  v_t = a_t;
  v_side = a_side;
  v_len = a_len;
  v_cost = a_cost;
}`;

const FS = `#version 300 es
precision highp float;
uniform float u_budget;   // seconds of one-way walking allowed
uniform float u_alpha;
uniform float u_glow;     // 1 for the soft halo pass
in float v_t;
in float v_side;
in float v_len;
in vec2 v_cost;
out vec4 color;
void main() {
  float along = clamp(v_t, 0.0, 1.0) * v_len;
  float cost = min(v_cost.x + along, v_cost.y + (v_len - along));
  if (cost > u_budget) discard;
  float k = clamp(cost / max(u_budget, 1.0), 0.0, 1.0);
  // white-hot near the pin, warm gold through the middle, amber at the edge
  vec3 near = vec3(1.0, 0.97, 0.88);
  vec3 mid  = vec3(1.0, 0.80, 0.42);
  vec3 far  = vec3(1.0, 0.55, 0.20);
  vec3 c = k < 0.45 ? mix(near, mid, k / 0.45) : mix(mid, far, (k - 0.45) / 0.55);
  // bright rim on the frontier: the last 20 seconds
  float rim = smoothstep(u_budget - 20.0, u_budget, cost);
  c = mix(c, vec3(1.0, 0.92, 0.7), rim * 0.7);
  float edge = abs(v_side);
  float aa = u_glow > 0.5 ? (1.0 - edge) * (1.0 - edge) : 1.0 - smoothstep(0.55, 1.0, edge);
  color = vec4(c * u_alpha * aa, u_alpha * aa);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

export function mercator(lon, lat) {
  const x = (lon + 180) / 360;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  return [x, y];
}

const UNREACHED = 1e7;

export class ReachLayer {
  constructor(graph, center) {
    this.id = "reach";
    this.type = "custom";
    this.renderingMode = "2d";
    this.graph = graph;
    this.budget = 0;
    this.visible = false;
    [this.cx, this.cy] = mercator(center[0], center[1]);
    this.buildSegments();
  }

  // Undirected segments from the CSR graph, plus 4 corners each.
  buildSegments() {
    const { n, offsets, targets, costs, coords } = this.graph;
    const us = [], vs = [], lens = [];
    for (let u = 0; u < n; u++) {
      for (let e = offsets[u]; e < offsets[u + 1]; e++) {
        const v = targets[e];
        if (v > u) { us.push(u); vs.push(v); lens.push(costs[e]); }
      }
    }
    const S = us.length;
    this.segU = Uint32Array.from(us);
    this.segV = Uint32Array.from(vs);
    this.segLen = Float32Array.from(lens);
    this.count = S;

    const merc = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const [x, y] = mercator(coords[2 * i], coords[2 * i + 1]);
      merc[2 * i] = x - this.cx; // small numbers keep float32 precise
      merc[2 * i + 1] = y - this.cy;
    }
    // per vertex: pos(2) other(2) side t len = 7 floats
    const stat = new Float32Array(S * 4 * 7);
    const idx = new Uint32Array(S * 6);
    const corners = [[0, 1], [0, -1], [1, 1], [1, -1]]; // [t, side]
    for (let s = 0; s < S; s++) {
      const u = us[s], v = vs[s];
      for (let c = 0; c < 4; c++) {
        const [t, side] = corners[c];
        const a = t ? v : u, b = t ? u : v;
        const o = (s * 4 + c) * 7;
        stat[o] = merc[2 * a]; stat[o + 1] = merc[2 * a + 1];
        stat[o + 2] = merc[2 * b]; stat[o + 3] = merc[2 * b + 1];
        stat[o + 4] = side; stat[o + 5] = t; stat[o + 6] = lens[s];
      }
      const b = s * 4;
      idx.set([b, b + 1, b + 2, b + 1, b + 3, b + 2], s * 6);
    }
    this.staticData = stat;
    this.indexData = idx;
    this.costData = new Float32Array(S * 4 * 2).fill(UNREACHED);
  }

  // New origin: copy per-node costs (seconds) onto segment corners.
  setCosts(dist) {
    const { segU, segV, count, costData } = this;
    for (let s = 0; s < count; s++) {
      let cu = dist[segU[s]], cv = dist[segV[s]];
      if (cu === Infinity) cu = UNREACHED;
      if (cv === Infinity) cv = UNREACHED;
      const o = s * 8;
      costData[o] = cu; costData[o + 1] = cv;
      costData[o + 2] = cu; costData[o + 3] = cv;
      costData[o + 4] = cu; costData[o + 5] = cv;
      costData[o + 6] = cu; costData[o + 7] = cv;
    }
    if (this.gl) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.costBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, costData);
    }
    this.visible = true;
    this.map?.triggerRepaint();
  }

  setBudget(seconds) {
    this.budget = seconds;
    this.map?.triggerRepaint();
  }

  onAdd(map, gl) {
    this.map = map;
    this.gl = gl;
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    this.prog = prog;
    this.u = {};
    for (const name of ["u_matrix", "u_viewport", "u_width", "u_budget", "u_alpha", "u_glow"]) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const stride = 7 * 4;
    this.staticBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.staticBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.staticData, gl.STATIC_DRAW);
    const attr = (name, size, off) => {
      const loc = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, off);
    };
    attr("a_pos", 2, 0);
    attr("a_other", 2, 8);
    attr("a_side", 1, 16);
    attr("a_t", 1, 20);
    attr("a_len", 1, 24);

    this.costBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.costBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.costData, gl.DYNAMIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_cost");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 8, 0);

    this.indexBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.indexData, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  render(gl, matrix) {
    if (!this.visible || this.budget <= 0) return;
    // shift the matrix to our local origin, in float64, then hand it over
    const m = matrix, cx = this.cx, cy = this.cy;
    const mm = new Float32Array(16);
    for (let i = 0; i < 12; i++) mm[i] = m[i];
    mm[12] = m[0] * cx + m[4] * cy + m[12];
    mm[13] = m[1] * cx + m[5] * cy + m[13];
    mm[14] = m[2] * cx + m[6] * cy + m[14];
    mm[15] = m[3] * cx + m[7] * cy + m[15];

    const dpr = window.devicePixelRatio || 1;
    const z = this.map.getZoom();
    const base = Math.max(1.0, Math.min(4.5, (z - 11.5) * 0.9)) * dpr;

    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.uniformMatrix4fv(this.u.u_matrix, false, mm);
    gl.uniform2f(this.u.u_viewport, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1f(this.u.u_budget, this.budget);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);

    // soft halo, then crisp core
    gl.uniform1f(this.u.u_width, base * 5);
    gl.uniform1f(this.u.u_alpha, 0.15);
    gl.uniform1f(this.u.u_glow, 1);
    gl.drawElements(gl.TRIANGLES, this.count * 6, gl.UNSIGNED_INT, 0);

    gl.uniform1f(this.u.u_width, base);
    gl.uniform1f(this.u.u_alpha, 0.95);
    gl.uniform1f(this.u.u_glow, 0);
    gl.drawElements(gl.TRIANGLES, this.count * 6, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);
  }
}
