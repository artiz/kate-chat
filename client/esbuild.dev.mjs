import http from "node:http";
import esbuild from "esbuild";
import { config } from "dotenv";
import { clean } from "esbuild-plugin-clean";
import { polyfillNode } from "esbuild-plugin-polyfill-node";
import { sassPlugin, postcssModules } from "esbuild-sass-plugin";
import fs from "fs";

// Create directory if it doesn't exist
if (!fs.existsSync("./dist")) {
  fs.mkdirSync("./dist");
}

// Load environment variables
config();

// Development build configuration
const context = await esbuild.context({
  entryPoints: ["./src/index.tsx"],
  outdir: "./dist",
  bundle: true,
  sourcemap: true,
  minify: false,
  format: "iife",
  splitting: false,
  loader: {
    ".js": "jsx",
    ".svg": "dataurl",
    ".png": "dataurl",
    ".jpg": "dataurl",
    ".gif": "dataurl",
    ".avif": "file",
    ".woff": "file",
    ".woff2": "file",
    ".ttf": "file",
    ".eot": "file",
  },
  alias: {
    // Use source files from @katechat/ui during development for easier debugging
    "@katechat/ui": "../packages/katechat-ui/src/index.ts",
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV || "development"),
    "process.env.APP_API_URL": JSON.stringify(process.env.APP_API_URL),
    "process.env.APP_WS_URL": JSON.stringify(process.env.APP_WS_URL),
    "process.env.RECAPTCHA_SITE_KEY": JSON.stringify(process.env.RECAPTCHA_SITE_KEY),
    "process.env.COMMIT_SHA": JSON.stringify(process.env.COMMIT_SHA || "dev"),
  },
  plugins: [
    clean({ patterns: ["./dist/*.js"] }),
    //polyfillNode(),
    sassPlugin({
      filter: /\.module\.scss$/,
      transform: postcssModules({}),
    }),
    sassPlugin({
      filter: /\.scss$/,
    }),
  ],
  logLevel: "info",
});

const PROXY_PORT = 3000;
const DEV_SRV_PORT = 8888;

const server = await context.serve({
  servedir: "./dist",
  host: "localhost",
  port: DEV_SRV_PORT,
  fallback: "./dist/index.html",
});

console.log("⚡ Development build complete!", server);

const { host, port } = server;

// Copy index.html to dist
fs.copyFileSync("./src/index.html", "./dist/index.html");
if (fs.existsSync("./src/index.css")) {
  fs.copyFileSync("./src/index.css", "./dist/index.css");
}

// Add HMR script to index.html
const indexContent = fs.readFileSync("./dist/index.html", "utf-8");
const updatedContent = indexContent.replace(
  "</body>",
  `<script>
// HMR with esbuild
const es = new EventSource('/esbuild');
es.addEventListener('change', (e) => {
  const { added, removed, updated } = JSON.parse(e.data);
  
  // Detect if CSS was updated, if so just refresh the stylesheet
  if (updated.some(path => path.endsWith('.css'))) {
    const links = document.querySelectorAll('link[rel="stylesheet"]');
    links.forEach(link => {
      const url = new URL(link.href);
      link.href = url.pathname + '?' + Date.now();
    });
    console.log('🔄 CSS updated without page reload');
    location.reload();
  } else {
    // For JS/component changes, reload the page
    console.log('🔄 Page reload triggered by file change');
    location.reload();
  }
});

es.onerror = () => {
  es.close();
  console.log('⚠️ EventSource disconnected, reconnecting in 3s...');
  setTimeout(() => location.reload(), 3000);
};
</script>
</body>`
);
fs.writeFileSync("./dist/index.html", updatedContent);

// Watch for file changes
context.watch();

// Start the server

http
  .createServer((req, res) => {
    // Reply 502 instead of crashing the whole dev server when a proxy target
    // is unreachable (e.g. the API is still starting up next to us).
    const proxyError = target => err => {
      console.error(`⚠️ Proxy error (:${target} ${req.url}): ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: "Bad Gateway", target: `:${target}`, message: err.message }));
    };

    const backendProxy = {
      hostname: host,
      port: 4000,
      path: req.url,
      method: req.method,
      headers: req.headers,
    };

    if (req.url.startsWith("/api/") || req.url.startsWith("/files/")) {
      const proxyReq = http.request(backendProxy, proxyRes => {
        console.log(`Proxying request to backend: ${req.url}`);
        res.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      });
      proxyReq.on("error", proxyError(backendProxy.port));
      return req.pipe(proxyReq, { end: true });
    }

    const frontendProxy = {
      hostname: host,
      port,
      path: req.url,
      method: req.method,
      headers: req.headers,
    };

    // Forward each incoming request to esbuild
    const proxyReq = http.request(frontendProxy, proxyRes => {
      // If esbuild returns "not found", send a custom 404 page
      if (proxyRes.statusCode === 404) {
        res.writeHead(404, { "Content-Type": "text/html" });
        res.end("<h1>A custom 404 page</h1>");
        return;
      }

      // Otherwise, forward the response from esbuild to the client
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    });
    proxyReq.on("error", proxyError(frontendProxy.port));

    // Forward the body of the request to esbuild
    req.pipe(proxyReq, { end: true });
  })
  .listen(PROXY_PORT)
  .on("listening", () => {
    console.log(`🚀 Proxy server running on http://localhost:${PROXY_PORT}`);
  });
