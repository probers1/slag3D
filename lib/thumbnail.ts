import path from "path";
import fs from "fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import puppeteer from "puppeteer";
import { THUMBNAILS_DIR, THREE_BUNDLE_PATH, resolveUploadsPath } from "../server/paths.ts";

export interface RenderJobData { modelId: string; filePath: string; fileType: "stl" | "obj" | "3mf" | "pdf" | "scad" | "gcode" | "step"; }

function getThreeBundle() {
  const candidates = [THREE_BUNDLE_PATH, path.resolve(process.cwd(), "lib", "three-bundle.js")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate, "utf-8");
  }
  return "";
}

const DEFAULT_TIMEOUT = 60000;

// Lazy-loaded occt-import-js (OpenCascade WASM) for STEP/STP tessellation.
// The module is a factory: calling it resolves the initialized instance.
let occtPromise: Promise<any> | null = null;
function getOcct(): Promise<any> {
  if (!occtPromise) {
    const req = createRequire(import.meta.url);
    const factory = req('occt-import-js');
    occtPromise = factory();
  }
  return occtPromise!;
}

// Avoid building enormous HTML documents for very large models. Anything
// larger falls back to the placeholder mesh instead of failing the render.
const MAX_INLINE_MODEL_BYTES = 25 * 1024 * 1024;

async function buildModelScript(filePath: string): Promise<string> {
  try {
    const ext = path.extname(filePath).toLowerCase();
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_INLINE_MODEL_BYTES) {
      console.warn(`[Thumbnail] Model is too large to inline (${stat.size} bytes); using placeholder`);
      return "";
    }

    if (ext === '.stl') {
      const base64 = fs.readFileSync(filePath).toString('base64');
      return `
        const binary = atob(${JSON.stringify(base64)});
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const geometry = new THREE.STLLoader().parse(bytes.buffer);
        geometry.computeVertexNormals();
        model = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.55, metalness: 0.1 }));
      `;
    }

    if (ext === '.obj') {
      const text = fs.readFileSync(filePath, 'utf8');
      return `
        model = new THREE.OBJLoader().parse(${JSON.stringify(text)});
        model.traverse((child) => {
          if (child.isMesh) {
            child.material = new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.55, metalness: 0.1 });
          }
        });
      `;
    }

    if (ext === '.3mf') {
      const base64 = fs.readFileSync(filePath).toString('base64');
      return `
        try {
          const binary = atob(${JSON.stringify(base64)});
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          model = new THREE.ThreeMFLoader().parse(bytes.buffer);
          model.traverse((child) => {
            if (child.isMesh) {
              child.material = new THREE.MeshStandardMaterial({ color: 0x3b82f6, roughness: 0.55, metalness: 0.1 });
            }
          });
        } catch (err) {
          console.warn('[Thumbnail] Could not parse 3MF:', err);
          model = null;
        }
      `;
    }

    // G-code files (.gcode, .gco, .g) - parse as cyan wireframe
    if (ext === '.gcode' || ext === '.gco' || ext === '.g') {
      const text = fs.readFileSync(filePath, 'utf8');
      return `
        const gcodeText = ${JSON.stringify(text)};
        const lines = gcodeText.split('\\n');
        const positions = [];
        const colors = [];
        let currentX = 0, currentY = 0, currentZ = 0;
        let isExtruding = false;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(';')) continue;

          const match = trimmed.match(/^G[01]\\s.*?X([+-]?\\d*\\.?\\d+).*?Y([+-]?\\d*\\.?\\d+)(?:.*?Z([+-]?\\d*\\.?\\d+))?(?:.*?E([+-]?\\d*\\.?\\d+))?/i);
          if (match) {
            const x = parseFloat(match[1]);
            const y = parseFloat(match[2]);
            const z = match[3] ? parseFloat(match[3]) : currentZ;
            const e = match[4] ? parseFloat(match[4]) : null;

            const isExtrusionMove = e !== null && e > 0;
            const isTravelMove = !isExtrusionMove && (match[0].startsWith('G0') || match[0].startsWith('G1'));

            // Add line segment from current position to new position
            positions.push(currentX, currentY, currentZ, x, y, z);
            const color = isExtrusionMove ? 0x00ffff : 0x888888; // Cyan for extrusion, gray for travel
            colors.push(
              (color >> 16) / 255, ((color >> 8) & 0xff) / 255, (color & 0xff) / 255,
              (color >> 16) / 255, ((color >> 8) & 0xff) / 255, (color & 0xff) / 255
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
          const material = new THREE.LineBasicMaterial({ vertexColors: true, linewidth: 2 });
          model = new THREE.LineSegments(geometry, material);
        } else {
          model = null;
        }
      `;
    }

    // STEP/STP files - tessellate with OpenCascade (occt-import-js) and build
    // a solid mesh. Falls back to the violet dodecahedron placeholder when
    // tessellation fails or the mesh is too large to inline.
    if (ext === '.step' || ext === '.stp') {
      try {
        const occt = await getOcct();
        const bytes = fs.readFileSync(filePath);
        const result = occt.ReadStepFile(bytes, null);
        if (!result.success || !result.meshes || result.meshes.length === 0) {
          console.warn('[Thumbnail] STEP tessellation returned no meshes; using placeholder');
          return "";
        }

        // Cap the inlined vertex count so huge CAD files don't bloat the page.
        let totalVerts = 0;
        for (const m of result.meshes) {
          totalVerts += m.attributes?.position?.array?.length ?? 0;
        }
        if (totalVerts === 0 || totalVerts > 2_000_000) {
          console.warn(`[Thumbnail] STEP mesh too large (${totalVerts} vertices); using placeholder`);
          return "";
        }

        const meshesJson = JSON.stringify(result.meshes
          .filter((m: any) => m.attributes?.position?.array?.length > 0)
          .map((m: any) => ({
            position: Array.from(m.attributes.position.array),
            index: Array.from(m.index?.array ?? []),
          })));

        return `
          const stepMeshes = ${meshesJson};
          const group = new THREE.Group();
          for (const m of stepMeshes) {
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.Float32BufferAttribute(m.position, 3));
            if (m.index.length > 0) geo.setIndex(m.index);
            geo.computeVertexNormals();
            group.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
              color: 0x8b5cf6, roughness: 0.55, metalness: 0.1
            })));
          }
          model = group;
        `;
      } catch (err: any) {
        console.warn(`[Thumbnail] STEP tessellation failed: ${err?.message || err}; using placeholder`);
        return "";
      }
    }
  } catch (err: any) {
    console.warn(`[Thumbnail] Could not inline model geometry: ${err?.message || err}`);
  }

  return "";
}

const nodeRequire = createRequire(import.meta.url);
const PDFJS_MODULE_PATH = nodeRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs');
const PDFJS_WORKER_PATH = nodeRequire.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

/**
 * Render the first page of a PDF into the standard 512x512 card thumbnail.
 *
 * pdf.js runs inside Puppeteer against a short-lived loopback server. Serving
 * the module, worker and document over HTTP (instead of injecting megabytes
 * through CDP) keeps memory bounded and gives the worker a normal same-origin
 * environment.
 */
// Shared Chromium instance (item #10): one browser for all render jobs
// instead of launching a fresh process per job/attempt. Lazy-launched on
// first use; if it crashes or disconnects, the next job relaunches it.
let sharedBrowser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
let browserLaunchPromise: Promise<Awaited<ReturnType<typeof puppeteer.launch>>> | null = null;

async function getSharedBrowser(): Promise<Awaited<ReturnType<typeof puppeteer.launch>>> {
    if (sharedBrowser && sharedBrowser.connected) return sharedBrowser;
    if (!browserLaunchPromise) {
        browserLaunchPromise = puppeteer.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--no-first-run',
                '--use-gl=angle',
                '--use-angle=swiftshader',
                '--enable-unsafe-swiftshader',
                '--enable-webgl',
                '--single-process',
            ],
        }).then((browser) => {
            sharedBrowser = browser;
            browser.on('disconnected', () => {
                sharedBrowser = null;
                browserLaunchPromise = null;
            });
            return browser;
        }).catch((err) => {
            // A failed launch must not poison the cache: clear it so the next
            // job can retry a fresh launch instead of awaiting a dead promise.
            browserLaunchPromise = null;
            throw err;
        });
    }
    return browserLaunchPromise;
}

/** Close the shared browser (called during graceful shutdown). */
export async function closeThumbnailBrowser(): Promise<void> {
    const browser = sharedBrowser;
    sharedBrowser = null;
    browserLaunchPromise = null;
    if (browser) { try { await browser.close(); } catch {} }
}
async function renderPdfThumbnail(modelId: string, filePath: string): Promise<string> {
    const pdfBytes = fs.readFileSync(filePath);
    if (pdfBytes.length > 150 * 1024 * 1024) {
        throw new Error(`PDF too large for thumbnail rendering (${pdfBytes.length} bytes)`);
    }

    const pdfjsSource = fs.readFileSync(PDFJS_MODULE_PATH);
    const workerSource = fs.readFileSync(PDFJS_WORKER_PATH);
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;padding:0;width:512px;height:512px;background:#ffffff;overflow:hidden}
      canvas{display:block}
    </style></head><body></body></html>`;

    const server = http.createServer((req, res) => {
        const url = (req.url || '').split('?')[0];
        if (url === '/pdf.mjs') {
            res.writeHead(200, { 'Content-Type': 'text/javascript' });
            return res.end(pdfjsSource);
        }
        if (url === '/pdf.worker.mjs') {
            res.writeHead(200, { 'Content-Type': 'text/javascript' });
            return res.end(workerSource);
        }
        if (url === '/document.pdf') {
            const range = req.headers.range;
            const match = range?.match(/bytes=(\d+)-(\d*)/);
            if (match) {
                const start = Number(match[1]);
                const end = match[2] ? Number(match[2]) : pdfBytes.length - 1;
                res.writeHead(206, {
                    'Content-Type': 'application/pdf',
                    'Accept-Ranges': 'bytes',
                    'Content-Range': `bytes ${start}-${end}/${pdfBytes.length}`,
                    'Content-Length': end - start + 1,
                });
                return res.end(pdfBytes.subarray(start, end + 1));
            }
            res.writeHead(200, {
                'Content-Type': 'application/pdf',
                'Accept-Ranges': 'bytes',
                'Content-Length': pdfBytes.length,
            });
            return res.end(pdfBytes);
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const browser = await getSharedBrowser();
    let page: import('puppeteer').Page | undefined;
    try {
        page = await browser.newPage();
        page.on('pageerror', (err) => {
            console.warn(`[Thumbnail] PDF page error: ${err instanceof Error ? err.message : String(err)}`);
        });
        await page.setViewport({ width: 512, height: 512, deviceScaleFactor: 1 });
        await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load', timeout: DEFAULT_TIMEOUT });

        await page.evaluate(async () => {
            const moduleUrl = '/pdf.mjs';
            const pdfjs = await import(moduleUrl);
            pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';
            const doc = await pdfjs.getDocument({ url: '/document.pdf', useSystemFonts: true }).promise;
            const pdfPage = await doc.getPage(1);
            const base = pdfPage.getViewport({ scale: 1 });
            const scale = Math.min(512 / base.width, 512 / base.height);
            const viewport = pdfPage.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = 512;
            canvas.height = 512;
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, 512, 512);
            ctx.save();
            ctx.translate((512 - viewport.width) / 2, (512 - viewport.height) / 2);
            await pdfPage.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
            ctx.restore();
            document.body.appendChild(canvas);
        });

        const outputDir = THUMBNAILS_DIR;
        if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
        const outputPath = path.resolve(outputDir, `${modelId}.png`);
        await page.screenshot({ path: outputPath + '.tmp', type: 'png' });
        fs.renameSync(outputPath + '.tmp', outputPath);
        return `/uploads/thumbnails/${modelId}.png`;
    } finally {
        if (page) { try { await page.close(); } catch {} }
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

export async function renderModelThumbnail({ modelId, filePath, fileType }: RenderJobData): Promise<string> {
    if (fileType === 'pdf') return renderPdfThumbnail(modelId, filePath);

    const outputDir = THUMBNAILS_DIR;
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    const outputPath = path.resolve(outputDir, `${modelId}.png`);
    const publicPath = `/uploads/thumbnails/${modelId}.png`;
    const fullPath = path.isAbsolute(filePath) ? filePath : resolveUploadsPath(filePath);

    if (!fs.existsSync(fullPath)) throw new Error(`File not found at ${fullPath}`);

    const modelScript = await buildModelScript(fullPath);
    const threeScript = getThreeBundle();

    let lastError: any;
    const attempts = [{ attempt: 1, timeoutMs: 15000 }, { attempt: 2, timeoutMs: 30000 }, { attempt: 3, timeoutMs: DEFAULT_TIMEOUT }];

    for (const cfg of attempts) {
        if (cfg.attempt > 1) console.log(`[Thumbnail] Retry ${cfg.attempt}`);

        try {
            const browser = await getSharedBrowser();

            let page: import('puppeteer').Page | undefined;
            try {
                page = await browser.newPage();
                page.on('pageerror', (err) => {
                    const message = err instanceof Error ? err.message : String(err);
                    console.warn(`[Thumbnail] Page error: ${message}`);
                });
                page.on('console', (msg) => {
                    if (msg.type() === 'error') console.warn(`[Thumbnail] Page console error: ${msg.text()}`);
                });
                await page.setViewport({ width: 512, height: 512 });

                if (!threeScript) throw new Error("Three.js bundle not found");

                const html = `<!DOCTYPE html><html>
<head><style>html,body{margin:0;padding:0;background:#0a0a0c;overflow:hidden}</style>
<script>${threeScript}</script></head>
<body>
<script>
  const THREE = window.THREE;
  const scene = new THREE.Scene();
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(512, 512);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  document.body.appendChild(renderer.domElement);

  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 3000);

  scene.add(new THREE.AmbientLight(0xffffff, 0.75));
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.0);
  keyLight.position.set(1, 1.5, 1);
  scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0xffffff, 0.8);
  fillLight.position.set(-1, -0.5, -1);
  scene.add(fillLight);

  let model = null;
  ${modelScript}
  const isScad = ${fileType === 'scad' ? 'true' : 'false'};
  const isGcode = ${fileType === 'gcode' ? 'true' : 'false'};
  const isStep = ${fileType === 'step' ? 'true' : 'false'};
  if (!model) {
    if (isScad) {
      // Create a SCAD-specific placeholder: a cube with distinctive color
      const boxGeo = new THREE.BoxGeometry(32, 48, 24);
      boxGeo.center();
      model = new THREE.Mesh(boxGeo, new THREE.MeshStandardMaterial({ 
        color: 0xf97316, // Orange color for SCAD
        roughness: 0.6,
        metalness: 0.1,
        transparent: true,
        opacity: 0.9
      }));
      
      // Add a wireframe overlay for SCAD indicator
      const edges = new THREE.EdgesGeometry(boxGeo);
      const wireframe = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ 
        color: 0xffffff, 
        transparent: true, 
        opacity: 0.5 
      }));
      model.add(wireframe);
    } else if (isGcode) {
      // G-code fallback: cyan wireframe box
      const boxGeo = new THREE.BoxGeometry(32, 48, 24);
      boxGeo.center();
      model = new THREE.LineSegments(
        new THREE.EdgesGeometry(boxGeo),
        new THREE.LineBasicMaterial({ color: 0x00ffff, linewidth: 2 })
      );
    } else if (isStep) {
      // STEP/STP fallback: violet wireframe dodecahedron
      const boxGeo = new THREE.DodecahedronGeometry(24, 0);
      boxGeo.center();
      model = new THREE.LineSegments(
        new THREE.EdgesGeometry(boxGeo),
        new THREE.LineBasicMaterial({ color: 0x8b5cf6, linewidth: 2 })
      );
    } else {
      const boxGeo = new THREE.BoxGeometry(32, 48, 24);
      boxGeo.center();
      model = new THREE.Mesh(boxGeo, new THREE.MeshStandardMaterial({ color: 0x3b82f6 }));
    }
  }
  scene.add(model);

  // Frame the model automatically, regardless of its scale or position.
  const box = new THREE.Box3().setFromObject(model);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const fitHeightDistance = maxDim / (2 * Math.tan((Math.PI * camera.fov) / 360));
  const distance = 1.5 * Math.max(fitHeightDistance, fitHeightDistance / camera.aspect);

  camera.near = Math.max(maxDim / 1000, 0.01);
  camera.far = maxDim * 1000;
  camera.position.set(center.x + distance * 0.8, center.y + distance * 0.7, center.z + distance);
  camera.lookAt(center);
  camera.updateProjectionMatrix();

  renderer.render(scene, camera);
</script>
</body></html>`;

                await page.setContent(html, { timeout: cfg.timeoutMs });
                // Wait for at least one painted frame before capturing.
                await page.evaluate(() => new Promise<void>((resolve) => {
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
                }));

                await page.screenshot({ path: outputPath + ".tmp", type: "png" });

                if (fs.existsSync(outputPath + ".tmp")) {
                    fs.renameSync(outputPath + ".tmp", outputPath);
                    return publicPath;
                }
            } catch (e) { lastError = e; } finally {
                if (page) { try { await page.close(); } catch {} }
            }
        } catch (e) { lastError = e as Error; if (!/(timeout|memory)/i.test((e as Error).message)) throw e; }
    }

    throw lastError || new Error(`All ${attempts.length} attempts failed for model ${modelId}`);
}
