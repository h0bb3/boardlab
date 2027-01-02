// SPDX-License-Identifier: GPL-3.0-only
// Local WebGL2 assembly preview. The 2D inspection camera and MCP stay independent.
import { isDark, lengthColours } from '../theme.js';
import { insidePolygon, padShape } from '../doc/geometry.js';
import { buildBoardMesh, HALF_THICKNESS } from './board-mesh.js';
import { bindCanvasPointers } from './canvas-pointers.js';

const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec4 finish;
layout(location=3) in float compState;
uniform mat3 rotation;
uniform vec2 size, scale, offset;
uniform float distanceMM, face;
uniform int pass;
out vec3 n, eye;
out vec4 material;
out vec2 uv;
out float heightMM;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1) * 2.0 - 1.0;
  if (pass == 0) {
    uv = corner;
    gl_Position = vec4(corner, 0.99, 1.0);
    return;
  }
  if (pass == 4) {
    vec3 dp = rotation * position;
    eye = vec3(0, 0, distanceMM) - dp;
    float dw = eye.z / distanceMM;
    gl_Position = vec4(dp.xy * scale + offset * dw, -dp.z * 1.5 / distanceMM, dw);
    return;
  }
  vec3 p = position;
  n = rotation * normal;
  material = finish;
  if (pass == 3) {
    if (compState > 2.5) {
      material = vec4(mix(finish.rgb, vec3(0.14, 0.96, 0.84), 0.80), 0.16);
    } else if (compState > 1.5) {
      material = vec4(mix(finish.rgb * 0.58, vec3(0.20, 0.76, 0.48), 0.62), 0.08);
    } else if (compState > 0.5) {
      material = vec4(mix(finish.rgb, vec3(0.08, 0.95, 1.0), 0.82), 0.18);
    }
  }
  if (pass != 3) {
    if (pass == 1) corner *= 1.35;
    p = vec3(corner * size * 0.5, face * ${HALF_THICKNESS});
    n = rotation[2] * face;
    // Fab already mirrors text and land positions when painting the back.
    uv = 0.5 + 0.5 * vec2(face * corner.x, -corner.y);
  }
  heightMM = p.z;
  p = rotation * p;
  eye = vec3(0, 0, distanceMM) - p;
  float w = eye.z / distanceMM;
  gl_Position = vec4(p.xy * scale + offset * w, -p.z * 1.5 / distanceMM, w);
  if (pass == 1) gl_Position.xy += vec2(0.012, -0.064) * w;
}`;

const fragment = `#version 300 es
precision highp float;
precision highp int;
uniform int pass;
uniform sampler2D surface;
uniform bool dark;
uniform vec4 drillColor;
in vec3 n, eye;
in vec4 material;
in vec2 uv;
in float heightMM;
out vec4 pixel;
void main() {
  if (pass == 4) {
    pixel = drillColor;
    return;
  }
  if (pass == 0) {
    float falloff = smoothstep(0.1, 1.55, length(uv - vec2(-0.15, 0.22)));
    vec3 centre = dark ? vec3(0.16, 0.225, 0.24) : vec3(0.977, 0.988, 0.99);
    vec3 rim = dark ? vec3(0.053, 0.095, 0.11) : vec3(0.815, 0.868, 0.88);
    pixel = vec4(mix(centre, rim, falloff), 1);
    return;
  }
  if (pass == 1) {
    vec2 inset = min(uv, 1.0 - uv);
    vec2 fade = smoothstep(vec2(-0.055, -0.105), vec2(0.055, 0.105), inset);
    float alpha = textureLod(surface, uv, 6.0).a;
    pixel = vec4(0.01, 0.047, 0.067, alpha * fade.x * fade.y * (dark ? 0.46 : 0.24));
    return;
  }
  vec3 colour = material.rgb;
  float metal = material.a;
  if (pass == 2) {
    vec4 texel = texture(surface, uv);
    if (texel.a < 0.5) discard;
    colour = texel.rgb;
    metal = 0.08 + 0.48 * smoothstep(0.18, 0.45, colour.r - colour.b) * colour.g;
  } else if (metal < 0.0) {
    // Stratified glass fibre at the routed edge.
    colour *= 0.91 + 0.08 * cos(heightMM * 23.0);
    if (abs(heightMM) > 0.715) colour *= vec3(0.74, 0.56, 0.37);
    metal = 0.025;
  }
  vec3 V = normalize(eye);
  vec3 N = normalize(n);
  if (dot(V, N) < 0.0) N = -N;
  vec3 L = normalize(vec3(-0.42, 0.72, 0.62));
  float diffuse = 0.54 + 0.51 * max(dot(N, L), 0.0) + 0.055 * N.y;
  float gloss = pow(max(dot(N, normalize(L + V)), 0.0), 42.0);
  vec3 R = reflect(-V, N);
  float strip = pow(max(0.0, 1.0 - abs(R.x + 0.42 * R.y - 0.27)), 5.0);
  float rim = pow(1.0 - max(dot(V, N), 0.0), 3.0);
  vec3 lit = colour * (diffuse + metal * (0.26 * strip - 0.24));
  lit += vec3(0.94, 0.97, 1.0) * (metal * (0.26 * gloss + 0.095 * strip) + 0.105 * rim);
  pixel = vec4(lit, 1);
}`;

/** Build 3D highlight collars (top ring, bottom ring, and barrel) for selected drill holes & slots. */
export function buildDrillHighlightMesh(holes, centre) {
  if (!holes?.length) return new Float32Array(0);
  const segs = 24;
  const zOut = HALF_THICKNESS + 0.08;
  // 6 triangles (18 vertices, 54 floats) per segment per hole.
  const out = new Float32Array(holes.length * segs * 54);
  let ptr = 0;
  const tri = (a, b, c) => {
    out[ptr++] = a[0]; out[ptr++] = a[1]; out[ptr++] = a[2];
    out[ptr++] = b[0]; out[ptr++] = b[1]; out[ptr++] = b[2];
    out[ptr++] = c[0]; out[ptr++] = c[1]; out[ptr++] = c[2];
  };
  const quad = (a, b, c, d) => {
    tri(a, b, c);
    tri(a, c, d);
  };
  for (const hole of holes) {
    const r = Math.max(0.12, (hole.diameter_mm || 0.3) * 0.5);
    // A mark is no hole: a thin ring on both faces, without a barrel over the copper in between.
    const ringW = hole.mark ? 0.18 : Math.max(0.45, Math.min(1.05, r * 0.45));
    const reach = hole.slot_length_mm && hole.slot_length_mm > hole.diameter_mm
      ? (hole.slot_length_mm - hole.diameter_mm) * 0.5
      : 0;
    const rad = ((hole.angle_deg || 0) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const ox = hole.x_mm - centre[0];
    const oy = hole.y_mm - centre[1];
    const inner = [];
    const outer = [];
    for (let i = 0; i < segs; i++) {
      const a = ((i + 0.5) * 2 * Math.PI) / segs;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const shift = Math.sign(ca) * reach;
      const iu = r * ca + shift;
      const iv = r * sa;
      const ou = (r + ringW) * ca + shift;
      const ov = (r + ringW) * sa;
      inner.push([ox + iu * cos - iv * sin, oy + iu * sin + iv * cos]);
      outer.push([ox + ou * cos - ov * sin, oy + ou * sin + ov * cos]);
    }
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs;
      const [ix0, iy0] = inner[i];
      const [ix1, iy1] = inner[j];
      const [ox0, oy0] = outer[i];
      const [ox1, oy1] = outer[j];
      // Top annular ring
      quad([ix0, iy0, zOut], [ox0, oy0, zOut], [ox1, oy1, zOut], [ix1, iy1, zOut]);
      // Bottom annular ring
      quad([ix1, iy1, -zOut], [ox1, oy1, -zOut], [ox0, oy0, -zOut], [ix0, iy0, -zOut]);
      // Inner barrel wall
      if (!hole.mark) quad([ix0, iy0, -zOut], [ix1, iy1, -zOut], [ix1, iy1, zOut], [ix0, iy0, zOut]);
    }
  }
  return out;
}

/** Ribbons along the traces and pads of some nets, on the layer they belong to. Vias get collars. */
export function buildNetMesh(inspect, roles, centre) {
  const last = Math.max(1, inspect.layers.length - 1);
  const height = layer => (1 - 2 * layer / last) * (HALF_THICKNESS + 0.06);
  const out = { longest: [], shortest: [], other: [] };
  function ribbon(list, path, width, z, closed = false) {
    // Repeated points have no direction.
    const pts = path.filter((p, i) => !i || Math.hypot(p[0] - path[i - 1][0], p[1] - path[i - 1][1]) > 1e-6)
      .map(([x, y]) => [x - centre[0], y - centre[1]]);
    if (closed) pts.push(pts[0]);
    const put = (...corners) => { for (const [x, y] of corners) list.push(x, y, z); };
    const r = width / 2;
    const normals = pts.slice(1).map(([x, y], i) => {
      const [dx, dy] = [x - pts[i][0], y - pts[i][1]];
      const length = Math.hypot(dx, dy) || 1;
      return [-dy / length * r, dx / length * r];
    });
    // Share the corner points between two pieces, so a see-through ribbon has no darker joints.
    const sides = pts.map(([x, y], i) => {
      const a = normals[i - 1] ?? (closed ? normals.at(-1) : normals[0]) ?? [r, 0];
      const b = normals[i] ?? (closed ? normals[0] : a);
      const [mx, my] = [a[0] + b[0], a[1] + b[1]];
      const scale = Math.min(2 * r * r / (mx * mx + my * my || 1e-9), r / (Math.hypot(mx, my) || 1e-9) * 2);
      return [[x + mx * scale, y + my * scale], [x - mx * scale, y - my * scale]];
    });
    for (let i = 1; i < pts.length; i++) {
      const [[a, b], [c, d]] = [sides[i - 1], sides[i]];
      put(a, b, d, a, d, c);
    }
    if (closed) return;
    // Round ends, also for a path with a single point.
    for (const [p, normal, sign] of [[pts[0], normals[0] ?? [0, r], 1], [pts.at(-1), normals.at(-1) ?? [0, r], -1]]) {
      const turn = i => {
        const angle = Math.PI * i / 8, [c, s] = [Math.cos(angle), Math.sin(angle)];
        return [p[0] + sign * (normal[0] * c - normal[1] * s), p[1] + sign * (normal[0] * s + normal[1] * c)];
      };
      for (let i = 0; i < 8; i++) put(p, turn(i), turn(i + 1));
    }
  }
  for (const trace of inspect.traces || []) {
    const role = roles.get(trace.net_id);
    if (role) ribbon(out[role], trace.pts, trace.width_mm, height(trace.layer));
  }
  for (const pad of inspect.pads || []) {
    const role = roles.get(pad.net_id);
    if (!role || !pad.shape) continue;
    const { pts, r, filled } = padShape(pad);
    // Outline a polygon, so that any shape is right without filling it.
    for (const layer of pad.layers) ribbon(out[role], pts, filled ? 0.16 : 2 * r, height(layer), filled);
  }
  for (const role of Object.keys(out)) {
    const holes = (inspect.vias || []).filter(v => roles.get(v.net_id) === role)
      .map(v => ({ x_mm: v.x_mm, y_mm: v.y_mm, diameter_mm: v.drill_mm }));
    for (const value of buildDrillHighlightMesh(holes, centre)) out[role].push(value);
  }
  return out;
}

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);

function createRenderer(canvas) {
  // Retain the completed frame for PNG download even between gestures.
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, preserveDrawingBuffer: true });
  if (!gl || gl.isContextLost()) throw new Error('WebGL2 unavailable');
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const reason = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(reason);
  }
  gl.useProgram(program);
  const uniform = name => gl.getUniformLocation(program, name);
  const pass = uniform('pass'), face = uniform('face'), matrix = uniform('rotation');
  const scale = uniform('scale'), offset = uniform('offset'), dark = uniform('dark');
  const drillColor = uniform('drillColor');
  const meshVao = gl.createVertexArray();
  gl.bindVertexArray(meshVao);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  for (const [loc, length, start] of [[0, 3, 0], [1, 3, 3], [2, 4, 6]]) {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, length, gl.FLOAT, false, 40, start * 4);
  }
  const stateBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, stateBuffer);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, false, 0, 0);
  const drillVao = gl.createVertexArray();
  gl.bindVertexArray(drillVao);
  const drillBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, drillBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  gl.bindVertexArray(meshVao);
  const textures = [gl.createTexture(), gl.createTexture()];
  const maxSize = Math.min(3072, gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  let count = 0;
  let marks = []; // What to draw on top: [first vertex, count, role or '' for drills].
  let states = new Uint8Array(4);
  function upload(board, mesh, mask, paintFace) {
    const { width, height } = board.bounds_mm;
    const density = Math.min(maxSize / Math.max(width, height), Math.sqrt(5000000 / (width * height)));
    const img = document.createElement('canvas');
    img.width = Math.max(1, Math.round(width * density));
    img.height = Math.max(1, Math.round(height * density));
    const g = img.getContext('2d');
    gl.uniform2f(uniform('size'), width, height);
    gl.uniform1f(uniform('distanceMM'), cameraDistance(width, height));
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    count = mesh.vertices.length / 10;
    states = new Uint8Array(Math.max(4, count));
    gl.bindBuffer(gl.ARRAY_BUFFER, stateBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, states, gl.DYNAMIC_DRAW);
    for (const [i, texture] of textures.entries()) {
      g.clearRect(0, 0, img.width, img.height);
      paintFace(g, board, mask, i === 1, mesh);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
      if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT,
        Math.min(4, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    }
    if (gl.getError() !== gl.NO_ERROR) throw new Error('Could not upload the PCB');
  }

  function setStates(mesh, selectedRef, assemble) {
    states.fill(0);
    const hl = assemble?.active && assemble.highlightRefs?.size ? assemble.highlightRefs : null;
    const placed = assemble?.active && assemble.placedRefs?.size ? assemble.placedRefs : null;
    for (const comp of mesh.components) {
      const ref = comp.placement.ref;
      const isHl = ref === selectedRef || Boolean(hl?.has(ref));
      const isPl = Boolean(placed?.has(ref));
      const code = isHl && isPl ? 3 : isPl ? 2 : isHl ? 1 : 0;
      if (code) states.fill(code, comp.start, comp.end);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, stateBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, states, gl.DYNAMIC_DRAW);
  }

  function setMarks(board, mesh, drills, nets) {
    const parts = drills?.holes?.length ? { '': buildDrillHighlightMesh(drills.holes, mesh.centre) } : {};
    if (nets) Object.assign(parts, buildNetMesh(board, nets.roles, mesh.centre));
    const size = Object.values(parts).reduce((sum, list) => sum + list.length, 0);
    const verts = new Float32Array(size);
    marks = [];
    let at = 0;
    for (const [role, list] of Object.entries(parts)) {
      if (list.length) marks.push([at / 3, list.length / 3, role]);
      verts.set(list, at);
      at += list.length;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, drillBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
  }

  function draw({ rotation, size, shift, white }) {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniformMatrix3fv(matrix, false, rotation);
    gl.uniform2fv(scale, size);
    gl.uniform2fv(offset, shift);
    gl.uniform1i(dark, isDark());
    gl.bindVertexArray(meshVao);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.uniform1i(pass, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1i(pass, 1);
    gl.uniform1f(face, 1);
    gl.bindTexture(gl.TEXTURE_2D, textures[0]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.uniform1i(pass, 2);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.uniform1f(face, -1);
    gl.bindTexture(gl.TEXTURE_2D, textures[1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.uniform1i(pass, 3);
    gl.drawArrays(gl.TRIANGLES, 0, count);
    if (marks.length) {
      const paint = alpha => {
        for (const [start, size, role] of marks) {
          const colour = role ? rgb(lengthColours[white ? 'dark' : 'light'][role]) : white ? [0.145, 0.267, 0.796] : [0.06, 0.95, 1.0];
          gl.uniform4fv(drillColor, [...colour, alpha]);
          gl.drawArrays(gl.TRIANGLES, start, size);
        }
      };
      gl.bindVertexArray(drillVao);
      gl.uniform1i(pass, 4);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthFunc(gl.LEQUAL);
      paint(0.96);
      gl.depthFunc(gl.GREATER);
      gl.depthMask(false);
      paint(0.40);
      gl.depthMask(true);
      gl.depthFunc(gl.LESS);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(meshVao);
    }
  }

  function dispose() {
    gl.deleteBuffer(buffer);
    gl.deleteBuffer(stateBuffer);
    gl.deleteBuffer(drillBuffer);
    gl.deleteVertexArray(meshVao);
    gl.deleteVertexArray(drillVao);
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteProgram(program);
  }
  return { upload, setStates, setMarks, draw, dispose };
}

// Column-major Y flip, then turn on the table and tilt about screen X.
export function boardRotation(turn, tilt, flip) {
  const c = Math.cos(turn), s = Math.sin(turn);
  const t = Math.cos(tilt), u = Math.sin(tilt);
  const f = Math.cos(flip), g = Math.sin(flip);
  return [c*f, t*s*f + u*g, u*s*f - t*g,
    -s, t*c, u*c,
    c*g, t*s*g - u*f, u*s*g + t*f];
}

const cameraDistance = (w, h) => Math.max(24, Math.hypot(w, h) * 2.1);
const defaultTurn = 0.45, defaultTilt = -0.76;

function hitsBox(origin, dir, { min, max }, limit) {
  let near = 0;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-10) {
      if (origin[i] < min[i] || origin[i] > max[i]) return false;
      continue;
    }
    const a = (min[i] - origin[i]) / dir[i], b = (max[i] - origin[i]) / dir[i];
    near = Math.max(near, Math.min(a, b));
    limit = Math.min(limit, Math.max(a, b));
    if (near > limit) return false;
  }
  return true;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];

// Refine each box hit against the triangles actually drawn. A ray can pass
// between pins or through the empty corner of a rotated component's box.
function intersect(vertices, start, end, origin, dir, limit) {
  for (let i = start * 10; i < end * 10; i += 30) {
    const a = vertices.subarray(i, i + 3);
    const ab = sub(vertices.subarray(i + 10, i + 13), a);
    const ac = sub(vertices.subarray(i + 20, i + 23), a);
    const p = cross(dir, ac), det = dot(ab, p);
    if (Math.abs(det) < 1e-10) continue;
    const s = sub(origin, a), u = dot(s, p) / det;
    if (u < -1e-8 || u > 1 + 1e-8) continue;
    const q = cross(s, ab), v = dot(dir, q) / det;
    if (v < -1e-8 || u + v > 1 + 1e-8) continue;
    const t = dot(ac, q) / det;
    if (t > 0 && t < limit) limit = t;
  }
  return limit;
}

export function pickComponent(mesh, { rotation: m, size, shift, distance, width, height }, x, y) {
  // Undo the vertex shader's perspective projection in CSS pixels. The
  // transpose of the orbit matrix takes the eye and ray back to board mm.
  const px = (2 * x / width - 1 - shift[0]) / size[0];
  const py = (1 - 2 * y / height - shift[1]) / size[1];
  const origin = [m[2], m[5], m[8]].map(z => z * distance);
  const dir = origin.map((v, i) => m[3*i] * px + m[3*i + 1] * py - v);
  let nearest = Infinity, hit = null;
  for (const component of mesh.components) {
    if (!hitsBox(origin, dir, component, nearest)) continue;
    const t = intersect(mesh.vertices, component.start, component.end, origin, dir, nearest);
    if (t < nearest) {
      nearest = t;
      hit = component;
    }
  }
  if (!hit) return null;

  // A far-side part may be visible past the board edge. Test the actual
  // surface and walls, including concavities and drilled holes.
  if (Math.abs(origin[2]) > HALF_THICKNESS &&
      Math.sign(origin[2]) * (origin[2] + nearest * dir[2]) > HALF_THICKNESS) return hit;
  for (const z of [-HALF_THICKNESS, HALF_THICKNESS]) {
    const t = (z - origin[2]) / dir[2];
    if (!(t > 0 && t < nearest)) continue;
    const x = mesh.centre[0] + origin[0] + t * dir[0];
    const y = mesh.centre[1] + origin[1] + t * dir[1];
    if (insidePolygon([x, y], mesh.outline) && !mesh.holes.some((h) => {
      if (h.length < 7) return (x - h[0]) ** 2 + (y - h[1]) ** 2 < h[2] * h[2];
      const [, , r, ax, ay, bx, by] = h;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      return (x - (ax + t * dx)) ** 2 + (y - (ay + t * dy)) ** 2 < r * r;
    })) return null;
  }
  return intersect(mesh.vertices, 0, mesh.wallEnd, origin, dir, nearest) < nearest ? null : hit;
}

// Size the initial view around the projected assembly, including protruding
// parts. Keep the same pixels/mm during orbit, even when viewed edge-on.
function framing(vertices, { width, height }, flipped) {
  const m = boardRotation(defaultTurn, defaultTilt, flipped ? Math.PI : 0);
  const distance = cameraDistance(width, height);
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (let i = 0; i < vertices.length; i += 10) {
    const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2];
    const w = 1 - (m[2] * x + m[5] * y + m[8] * z) / distance;
    const px = (m[0] * x + m[3] * y + m[6] * z) / w;
    const py = (m[1] * x + m[4] * y + m[7] * z) / w;
    left = Math.min(left, px);
    right = Math.max(right, px);
    bottom = Math.min(bottom, py);
    top = Math.max(top, py);
  }
  return { width: right - left, height: top - bottom, x: (right + left) / 2, y: (top + bottom) / 2 };
}

export function createBoard3D(canvas, { paintFace, visibleBounds, onSide, onSelect, onUnavailable }) {
  let renderer, project, inspect, mesh, mask, frame, camera, selected;
  let turn, tilt, flipAngle, target, animation;
  let flipTargetSide = null;
  let zoom = 1;
  let lastLayout = '';
  let lastStateKey = '';
  let lastDrillRef = null;
  let lastDrillId = '';
  let lastNets = null;
  let focus = null, lastFocus = null; // A point on the board to keep in the middle.
  let bottom = false;

  function draw() {
    if (!renderer || canvas.hidden) return;
    const rect = canvas.getBoundingClientRect();
    const [top, end] = visibleBounds();
    const height = end - top;
    if (rect.width < 1 || height < 1) return;
    const px = 0.88 * Math.min(rect.width / frame.width, height / frame.height);
    const sx = px * 2 / rect.width, sy = px * 2 / rect.height;
    const rotation = boardRotation(turn, tilt, flipAngle);
    const size = [sx * zoom, sy * zoom];
    const middle = 1 - (end + top) / rect.height;
    const distance = cameraDistance(inspect.bounds_mm.width, inspect.bounds_mm.height);
    let shift = [-frame.x * sx, middle - frame.y * sy];
    if (focus) {
      // The vertex shader divides by w before it adds the shift.
      const [x, y] = [focus.x_mm - mesh.centre[0], focus.y_mm - mesh.centre[1]];
      const z = rotation[8] < 0 ? -HALF_THICKNESS : HALF_THICKNESS;
      const [px, py, pz] = [0, 1, 2].map(k => rotation[k] * x + rotation[k + 3] * y + rotation[k + 6] * z);
      const w = 1 - pz / distance;
      shift = [-px * size[0] / w, middle - py * size[1] / w];
    }
    camera = {
      rotation, size, shift,
      width: rect.width, height: rect.height,
      distance,
      white: mask === 'white',
    };
    renderer.draw(camera);
    if (bottom !== (rotation[8] < 0)) {
      bottom = !bottom;
      onSide(bottom);
    }
  }

  function resize(force = false) {
    if (!renderer || canvas.hidden) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(2, Math.max(1.5, window.devicePixelRatio || 1));
    const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
    const layout = [w, h, ...visibleBounds()].join();
    if (!force && layout === lastLayout) return;
    lastLayout = layout;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    draw();
  }

  function reset(flipped) {
    cancelAnimationFrame(animation);
    flipTargetSide = null;
    target = flipAngle = flipped ? Math.PI : 0;
    turn = defaultTurn;
    tilt = defaultTilt;
    zoom = 1;
    focus = null;
    frame = framing(mesh.vertices, inspect.bounds_mm, flipped);
  }
  function fit() {
    if (!renderer) return;
    reset(false);
    draw();
  }

  function flip() {
    cancelAnimationFrame(animation);
    const start = performance.now(), from = flipAngle;
    const nextSide = flipTargetSide !== null ? !flipTargetSide : !bottom;
    flipTargetSide = nextSide;
    target = target ? 0 : Math.PI;
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 460;
    function tick(now) {
      const t = duration ? Math.min(1, Math.max(0, now - start) / duration) : 1;
      flipAngle = from + (target - from) * t * t * (3 - 2 * t);
      draw();
      if (t < 1) animation = requestAnimationFrame(tick);
      else flipTargetSide = null;
    }
    tick(start);
  }

  function setSide(back) {
    if (!renderer) return;
    const want = Boolean(back);
    const showingBack = flipTargetSide !== null ? flipTargetSide : bottom;
    if (showingBack !== want) flip();
  }

  function zoomBy(factor) {
    zoom = Math.min(8, Math.max(0.25, zoom * factor));
    draw();
  }
  const pick = (x, y) => camera && pickComponent(mesh, camera, x, y);
  const clearHover = () => canvas.classList.remove('over-part');
  canvas.addEventListener('pointerleave', clearHover);
  // Pointerup has no click count. Save the selection before the first
  // mouse click so a double-click on a part still means only Fit.
  let beforeClick;
  canvas.addEventListener('mousedown', e => {
    if (e.detail === 1) beforeClick = selected;
  });
  bindCanvasPointers(canvas, {
    hover(x, y, e) {
      if (e.pointerType === 'touch' || e.buttons) return clearHover();
      canvas.classList.toggle('over-part', !!pick(x, y));
    },
    tap(x, y) {
      const hit = pick(x, y);
      if (hit !== selected) onSelect(hit?.placement ?? null);
    },
    zoomBy,
    panBy(dx, dy) {
      const rate = Math.PI / Math.max(220, Math.min(canvas.clientWidth, canvas.clientHeight));
      turn += dx * rate;
      tilt += dy * rate;
      draw();
    },
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.18 : 1 / 1.18);
  }, { passive: false });
  canvas.addEventListener('dblclick', () => {
    if (selected !== beforeClick) onSelect(beforeClick?.placement ?? null);
    fit();
  });
  new ResizeObserver(() => resize()).observe(canvas);

  function close() {
    cancelAnimationFrame(animation);
    flipTargetSide = null;
    if (!renderer) return;
    renderer.dispose();
    clearHover();
    renderer = project = inspect = mesh = camera = selected = null;
    focus = lastFocus = null;
    lastStateKey = '';
    lastDrillRef = null;
    lastDrillId = '';
    lastNets = null;
    canvas.width = canvas.height = 1;
  }
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    if (renderer) onUnavailable();
  });
  function show(board, { root, symbols, boardBytes, selectedRef, colour, flipped, assemble, drills, nets = null }) {
    try {
      renderer ??= createRenderer(canvas);
      const changed = inspect !== board;
      if (changed) {
        beforeClick = null;
        // Routing, discarding and undoing replace the geometry. Only a
        // new project or a resized board needs a new camera.
        const refit = project !== root || !inspect || board.bounds_mm.width !== inspect.bounds_mm.width ||
          board.bounds_mm.height !== inspect.bounds_mm.height;
        project = root;
        inspect = board;
        mesh = buildBoardMesh(board, symbols, boardBytes);
        if (refit) reset(flipped);
      }
      const repaint = changed || mask !== colour;
      if (repaint) {
        mask = colour;
        renderer.upload(board, mesh, mask, paintFace);
        lastStateKey = '';
      }
      const hit = selectedRef ? mesh.components.find(c => c.placement.ref === selectedRef) : null;
      const hlKey = assemble?.active && assemble.highlightRefs?.size ? [...assemble.highlightRefs].sort().join(',') : '';
      const plKey = assemble?.active && assemble.placedRefs?.size ? [...assemble.placedRefs].sort().join(',') : '';
      const stateKey = `${selectedRef || ''}|${hlKey}|${plKey}`;
      const stateChanged = stateKey !== lastStateKey;
      if (stateChanged) {
        lastStateKey = stateKey;
        renderer.setStates(mesh, selectedRef, assemble);
      }
      const nextDrillId = drills?.groupId || '';
      const nextDrillHoles = drills?.holes?.length ? drills.holes : null;
      // A new board needs its own marks, also when that means none.
      const drillChanged = repaint || nextDrillId !== lastDrillId || nextDrillHoles !== lastDrillRef || nets !== lastNets;
      if (drillChanged) {
        lastDrillId = nextDrillId;
        lastDrillRef = nextDrillHoles;
        lastNets = nets;
        renderer.setMarks(board, mesh, drills, nets);
      }
      const nextFocus = drills?.focus ?? nets?.focus ?? null;
      const focusChanged = nextFocus !== lastFocus;
      if (focusChanged) {
        lastFocus = nextFocus;
        // Clearing the mark leaves the camera where it is. Fit takes it back.
        if (lastFocus) {
          focus = lastFocus;
          zoom = Math.min(8, Math.max(1, Math.min(frame.width, frame.height) / focus.span_mm));
        }
      }
      const redraw = repaint || stateChanged || drillChanged || focusChanged || hit !== selected;
      selected = hit;
      resize(redraw);
    } catch (error) {
      console.warn('PCB preview:', error.message);
      onUnavailable();
    }
  }
  return { show, close, fit, zoomBy, flip, setSide, draw, get flipped() { return bottom; } };
}
