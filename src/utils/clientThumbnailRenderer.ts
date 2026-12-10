import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { apiFetch, getStoredToken } from './api';

// Cache of model IDs currently being processed client-side to prevent duplicates
const renderingQueue = new Set<string>();

export async function renderThumbnailInBrowser(
  modelId: string,
  filePath: string,
  onComplete?: (thumbnailPath: string) => void,
): Promise<boolean> {
  if (renderingQueue.has(modelId)) return false;
  renderingQueue.add(modelId);

  try {
    const ext = filePath.split('.').pop()?.toLowerCase() || 'stl';

    // Create offscreen canvas (512x512)
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;

    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    renderer.setSize(512, 512);
    renderer.setPixelRatio(1);
    renderer.setClearColor(0x121214, 1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x121214);

    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 4000);

    // Studio 3-point lighting
    scene.add(new THREE.AmbientLight(0xffffff, 0.65));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.1);
    keyLight.position.set(1, 2, 1.5).normalize();
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0x8899bb, 0.35);
    fillLight.position.set(-1, -0.5, -1).normalize();
    scene.add(fillLight);

    const material = new THREE.MeshStandardMaterial({
      color: 0x3b82f6,
      roughness: 0.35,
      metalness: 0.25,
    });

    const fitAndRender = async (object: THREE.Object3D) => {
      scene.add(object);

      const box = new THREE.Box3().setFromObject(object);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());

      object.position.x += -center.x;
      object.position.y += -center.y;
      object.position.z += -center.z;

      const maxDim = Math.max(size.x, size.y, size.z) || 10;
      const fov = 45 * (Math.PI / 180);
      const cameraZ = Math.abs(maxDim / 2 / Math.tan(fov / 2)) * 1.35;

      camera.position.set(cameraZ * 0.75, cameraZ * 0.55, cameraZ * 0.85);
      camera.lookAt(0, 0, 0);

      renderer.render(scene, camera);

      const dataUrl = canvas.toDataURL('image/png');

      // Upload rendered thumbnail to server
      const res = await apiFetch('/api/models/' + modelId + '/thumbnail-client', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageBase64: dataUrl }),
      });

      if (res.ok) {
        const data = await res.json();
        if (onComplete && data.thumbnail_path) {
          onComplete(data.thumbnail_path);
        }
      }

      // Cleanup
      renderer.dispose();
      material.dispose();
    };

    const storedAuthToken = getStoredToken();

    if (ext === 'stl') {
      const loader = new STLLoader();
      if (storedAuthToken) {
        loader.setRequestHeader({ Authorization: 'Bearer ' + storedAuthToken });
      }
      const geometry = await loader.loadAsync(filePath);
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, material);
      await fitAndRender(mesh);
      geometry.dispose();
    } else if (ext === 'obj') {
      const loader = new OBJLoader();
      if (storedAuthToken) {
        loader.setRequestHeader({ Authorization: 'Bearer ' + storedAuthToken });
      }
      const obj = await loader.loadAsync(filePath);
      obj.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          (child as THREE.Mesh).material = material;
        }
      });
      await fitAndRender(obj);
    } else if (ext === '3mf') {
      const loader = new ThreeMFLoader();
      if (storedAuthToken) {
        loader.setRequestHeader({ Authorization: 'Bearer ' + storedAuthToken });
      }
      const group = await loader.loadAsync(filePath);
      group.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          (child as THREE.Mesh).material = material;
        }
      });
      await fitAndRender(group);
    } else if (ext === 'scad') {
      // SCAD files are OpenSCAD source code - render a generic orange cube placeholder
      const scadMaterial = new THREE.MeshStandardMaterial({
        color: 0xf97316, // Orange for SCAD
        roughness: 0.6,
        metalness: 0.1,
        transparent: true,
        opacity: 0.9,
      });
      const boxGeo = new THREE.BoxGeometry(32, 48, 24);
      boxGeo.center();
      const mesh = new THREE.Mesh(boxGeo, scadMaterial);

      // Add wireframe overlay
      const edges = new THREE.EdgesGeometry(boxGeo);
      const wireframe = new THREE.LineSegments(
        edges,
        new THREE.LineBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: 0.5,
        }),
      );
      mesh.add(wireframe);

      await fitAndRender(mesh);
      boxGeo.dispose();
      scadMaterial.dispose();
    } else if (ext === 'gcode' || ext === 'gco' || ext === 'g') {
      // G-code files - parse inline and render as wireframe
      const res = await fetch(filePath, {
        headers: storedAuthToken ? { Authorization: 'Bearer ' + storedAuthToken } : {},
      });
      const text = await res.text();
      const lines = text.split('\n');
      const positions = [];
      const colors = [];
      let currentX = 0,
        currentY = 0,
        currentZ = 0;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(';')) continue;

        const match = trimmed.match(
          /^G[01]\s.*?X([+-]?\d*\.?\d+).*?Y([+-]?\d*\.?\d+)(?:.*?Z([+-]?\d*\.?\d+))?(?:.*?E([+-]?\d*\.?\d+))?/i,
        );
        if (match) {
          const x = parseFloat(match[1]);
          const y = parseFloat(match[2]);
          const z = match[3] ? parseFloat(match[3]) : currentZ;
          const e = match[4] ? parseFloat(match[4]) : null;

          const isExtrusionMove = e !== null && e > 0;

          // Add line segment from current position to new position
          positions.push(currentX, currentY, currentZ, x, y, z);
          const color = isExtrusionMove ? 0x00ffff : 0x888888; // Cyan for extrusion, gray for travel
          colors.push(
            (color >> 16) / 255,
            ((color >> 8) & 0xff) / 255,
            (color & 0xff) / 255,
            (color >> 16) / 255,
            ((color >> 8) & 0xff) / 255,
            (color & 0xff) / 255,
          );

          currentX = x;
          currentY = y;
          currentZ = z;
        }
      }

      if (positions.length >= 6) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        const lineMaterial = new THREE.LineBasicMaterial({ vertexColors: true, linewidth: 2 });
        const lineMesh = new THREE.LineSegments(geometry, lineMaterial);
        await fitAndRender(lineMesh);
      } else {
        // Fallback: cyan wireframe box
        const geom = new THREE.BoxGeometry(32, 48, 24);
        geom.center();
        const mesh = new THREE.LineSegments(
          new THREE.EdgesGeometry(geom),
          new THREE.LineBasicMaterial({ color: 0x00ffff, linewidth: 2 }),
        );
        await fitAndRender(mesh);
        geom.dispose();
      }
    } else if (ext === 'step' || ext === 'stp') {
      // STEP/STP files - placeholder (violet wireframe dodecahedron)
      const geom = new THREE.DodecahedronGeometry(20, 0);
      const stepMaterial = new THREE.LineBasicMaterial({ color: 0x8b5cf6, linewidth: 2 });
      const mesh = new THREE.LineSegments(new THREE.EdgesGeometry(geom), stepMaterial);
      await fitAndRender(mesh);
      geom.dispose();
      stepMaterial.dispose();
    } else {
      const geom = new THREE.DodecahedronGeometry(20, 0);
      const mesh = new THREE.Mesh(geom, material);
      await fitAndRender(mesh);
      geom.dispose();
    }

    return true;
  } catch (err) {
    console.warn('[SLAG3D Fallback] Client render error for model ' + modelId + ':', err);
    return false;
  } finally {
    renderingQueue.delete(modelId);
  }
}
