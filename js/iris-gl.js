// The iris itself: strands of muscle between the pupil and the rim, one fragment shader over one triangle. It has no
// clock. Everything it draws follows from where the pupil is and how wide, so the strands stretch when a freeze
// tightens it and lean when it looks away, and an eye at rest is a still picture. The average stays the stage's grey.
// iris.js draws the lids, the pupil and the frame ticks over it, and a flat disc when there is no WebGL 2.

const VERT = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
uniform float u_r;      // the rim, in device pixels: the canvas is the square around it
uniform vec3  u_pupil;  // centre and radius, in rims
uniform float u_wash;   // 1 the moment a freeze is caught, then fading
out vec4 color;

float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
/** Strands: noise read off a circle, so it closes on itself, sharpened to ridges. */
float strands(vec2 dir, float n, float along) { return 1.0 - abs(2.0 * noise(dir * n + along) - 1.0); }

void main() {
  vec2 p = gl_FragCoord.xy / u_r - 1.0;
  float r = length(p);
  // The strands hold on to the rim and to the pupil: near the pupil they turn about its centre, at the rim about the eye's.
  vec2 d = p - u_pupil.xy * (1.0 - r);
  float len = max(length(d), 1e-4), s = clamp((len - u_pupil.z) / (1.0 - u_pupil.z), 0.0, 1.0);
  vec2 dir = d / len;
  float bend = (noise(dir * 4.0 + s * 1.7) - 0.5) * 0.16;
  dir = normalize(dir + bend * vec2(-dir.y, dir.x));

  float fine = smoothstep(1.5, 4.0, len * u_r / 58.0); // strands thinner than a pixel or two only shimmer
  float f = 0.62 * strands(dir, 21.0, s * 0.9) + 0.38 * mix(0.5, strands(dir, 58.0, s * 2.1), fine);
  float ruff = 0.24 + 0.07 * noise(dir * 7.0);         // the ruffled ring a third of the way out
  float ring = smoothstep(0.07, 0.0, abs(s - ruff));
  float gaps = smoothstep(0.62, 0.8, noise(dir * 6.5 + s * 3.0)) * smoothstep(ruff, ruff + 0.12, s) * smoothstep(0.95, 0.7, s);
  float rim = smoothstep(0.84, 1.0, r);

  float shade = 0.5 + (f - 0.5) * 0.42 + ring * 0.09 - gaps * 0.13 - rim * 0.2 - 0.007;
  vec3 tint = mix(vec3(1.0), vec3(2.0, 1.098, 0.204), u_wash); // 1 = the stage's #808080, the other #FF8C1A
  float a = 1.0 - smoothstep(1.0 - 1.5 / u_r, 1.0, r);
  color = vec4(clamp(tint * shade, 0.0, 1.0) * a, a);
}`;

/** A square canvas with the iris in it, or null when it cannot be drawn. `d` = its width in device pixels, the rest in rims. */
export function strandIris() {
  const canvas = document.createElement("canvas");
  let gl = null, at = null;
  const start = () => {
    at = null;
    gl = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: "low-power" });
    if (!gl) return;
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) console.warn("the iris is drawn flat:", gl.getProgramInfoLog(prog), ...gl.getAttachedShaders(prog).map((x) => gl.getShaderInfoLog(x)));
      return;
    }
    gl.useProgram(prog);
    at = Object.fromEntries(["u_r", "u_pupil", "u_wash"].map((n) => [n, gl.getUniformLocation(prog, n)]));
  };
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); at = null; });
  canvas.addEventListener("webglcontextrestored", start);
  start();

  return (d, x, y, pupil, wash) => {
    if (!at) return null;
    if (canvas.width !== d) canvas.width = canvas.height = d;
    gl.viewport(0, 0, d, d);
    gl.uniform1f(at.u_r, d / 2);
    gl.uniform3f(at.u_pupil, x, -y, pupil); // up is up in there
    gl.uniform1f(at.u_wash, wash);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return canvas;
  };
}
