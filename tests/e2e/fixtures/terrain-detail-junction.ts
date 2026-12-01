import * as THREE from 'three';
import { TERRAIN_SIZE } from '../../../src/render/GroundExtension';
import { buildAdaptiveTerrainGeometry, type TerrainMeshPlan, type TerrainSampler } from '../../../src/render/terrainMesh';
import { createSlopeTexture, createSourceNormalUniforms, installSourceNormals } from '../../../src/render/sourceNormals';

// Deterministic issue #90 geometry, with no lighting, weather, material
// stochasticity or camera-driven LOD changes in the diagnostic image.
const segments = new Array<number>(64).fill(16);
segments[1] = 8;
const plan: TerrainMeshPlan = {
  segments, key: segments.join(','), maxSegments: 16,
  vertexCount: segments.reduce((n, s) => n + (s + 1) ** 2, 0),
  triangleCount: segments.reduce((n, s) => n + 2 * s * s, 0),
};
const n = 65;
const sampler: TerrainSampler = {
  resolution: n, detailPeriodMeters: 1, height: () => 0, normal: () => [0, 1, 0],
  heightForSpacing: cells => cells < 1 ? u => u : () => 0,
};
const geometry = buildAdaptiveTerrainGeometry(sampler, plan, 100, 100);
const source = createSourceNormalUniforms();
const texture = createSlopeTexture({ x: new Float32Array(n * n), z: new Float32Array(n * n) }, n);
source.nhSlopeMap.value = texture;
source.nhSlopeSize.value.set(n, n);
source.nhSourceNormals.value = 1;

const material = new THREE.MeshStandardMaterial();
material.onBeforeCompile = shader => {
  shader.vertexShader = 'varying vec3 vNHPosition;\n' +
    shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvNHPosition = transformed;');
  shader.fragmentShader = 'varying vec3 vNHPosition;\nuniform float nhMeadowBlend;\n' + shader.fragmentShader;
  shader.uniforms.nhMeadowBlend = { value: 0 };
  installSourceNormals(shader, source);
  // Read the real source-normal shader result in view space, without lights
  // or tone mapping hiding a discontinuity. No duplicate shader math.
  shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>',
    'gl_FragColor = vec4(normal * 0.5 + 0.5, 1.0);');
};

const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(256, 256);
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
const canvas = renderer.domElement;
canvas.id = 'junction';
document.body.appendChild(canvas);
const scene = new THREE.Scene();
scene.add(new THREE.Mesh(geometry, material));
const step = TERRAIN_SIZE / 128, half = 2 * step;
const x = (0.25 - 0.5) * TERRAIN_SIZE;
const z = ((1 + 1 / 16) / 8 - 0.5) * TERRAIN_SIZE;
const camera = new THREE.OrthographicCamera(-half, half, half, -half, 0.1, 10);
camera.up.set(0, 0, -1);
camera.position.set(x, 5, z);
camera.lookAt(x, 0, z);
renderer.render(scene, camera);

// The camera is centred on the duplicated vertex at row 1. These two
// adjacent pixels lie on opposite sides of the equal-density edge.
const gl = renderer.getContext();
const pixels = new Uint8Array(8);
gl.readPixels(127, 128, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL normal readback failed.');
canvas.dataset.seamPixels = JSON.stringify(Array.from(pixels));
window.addEventListener('pagehide', () => {
  geometry.dispose(); material.dispose(); texture.dispose(); renderer.dispose();
}, { once: true });
