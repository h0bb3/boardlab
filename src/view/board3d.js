// SPDX-License-Identifier: GPL-3.0-only
// Local WebGL2 assembly preview. The 2D inspection camera and MCP stay independent.
import { isDark } from '../theme.js';
import { buildBoardMesh, HALF_THICKNESS } from './board-mesh.js';
import { bindCanvasPointers } from './canvas-pointers.js';

const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec4 finish;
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
  vec3 p = position;
  n = rotation * normal;
  material = finish;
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
in vec3 n, eye;
in vec4 material;
in vec2 uv;
in float heightMM;
out vec4 pixel;
void main() {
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
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  for (const [loc, length, start] of [[0, 3, 0], [1, 3, 3], [2, 4, 6]]) {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, length, gl.FLOAT, false, 40, start * 4);
  }
  const textures = [gl.createTexture(), gl.createTexture()];
  const maxSize = Math.min(3072, gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  let count;
  function upload(board, mesh, mask, paintFace) {
    const { width, height } = board.bounds_mm;
    const density = Math.min(maxSize / Math.max(width, height), Math.sqrt(5000000 / (width * height)));
    const img = document.createElement('canvas');
    img.width = Math.max(1, Math.round(width * density));
    img.height = Math.max(1, Math.round(height * density));
    const g = img.getContext('2d');
    gl.uniform2f(uniform('size'), width, height);
    gl.uniform1f(uniform('distanceMM'), cameraDistance(width, height));
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    count = mesh.vertices.length / 10;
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

  function draw(rotation, size, shift) {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniformMatrix3fv(matrix, false, rotation);
    gl.uniform2fv(scale, size);
    gl.uniform2fv(offset, shift);
    gl.uniform1i(dark, isDark());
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
  }

  function dispose() {
    gl.deleteBuffer(buffer);
    for (const texture of textures) gl.deleteTexture(texture);
    gl.deleteProgram(program);
  }
  return { upload, draw, dispose };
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

export function createBoard3D(canvas, { paintFace, visibleBounds, onSide, onUnavailable }) {
  let renderer, project, inspect, mesh, mask, frame;
  let turn, tilt, flipAngle, target, animation;
  let zoom = 1;
  let lastLayout = '';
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
    renderer.draw(rotation, [sx * zoom, sy * zoom],
      [-frame.x * sx, 1 - (end + top) / rect.height - frame.y * sy]);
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
    target = flipAngle = flipped ? Math.PI : 0;
    turn = defaultTurn;
    tilt = defaultTilt;
    zoom = 1;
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
    target = target ? 0 : Math.PI;
    const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 460;
    function tick(now) {
      const t = duration ? Math.min(1, Math.max(0, now - start) / duration) : 1;
      flipAngle = from + (target - from) * t * t * (3 - 2 * t);
      draw();
      if (t < 1) animation = requestAnimationFrame(tick);
    }
    tick(start);
  }

  function zoomBy(factor) {
    zoom = Math.min(8, Math.max(0.25, zoom * factor));
    draw();
  }
  bindCanvasPointers(canvas, {
    hover() {}, tap() {}, zoomBy,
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
  canvas.addEventListener('dblclick', fit);
  new ResizeObserver(() => resize()).observe(canvas);

  function close() {
    cancelAnimationFrame(animation);
    if (!renderer) return;
    renderer.dispose();
    renderer = project = inspect = mesh = null;
    canvas.width = canvas.height = 1;
  }
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    if (renderer) onUnavailable();
  });
  function show(board, { root, symbols, colour, flipped }) {
    try {
      renderer ??= createRenderer(canvas);
      const changed = inspect !== board;
      if (changed) {
        // Routing, discarding and undoing replace the geometry. Only a
        // new project or a resized board needs a new camera.
        const refit = project !== root || !inspect || board.bounds_mm.width !== inspect.bounds_mm.width ||
          board.bounds_mm.height !== inspect.bounds_mm.height;
        project = root;
        inspect = board;
        mesh = buildBoardMesh(board, symbols);
        if (refit) reset(flipped);
      }
      const repaint = changed || mask !== colour;
      if (repaint) {
        mask = colour;
        renderer.upload(board, mesh, mask, paintFace);
      }
      resize(repaint);
    } catch (error) {
      console.warn('PCB preview:', error.message);
      onUnavailable();
    }
  }
  return { show, close, fit, zoomBy, flip, draw, get flipped() { return bottom; } };
}
