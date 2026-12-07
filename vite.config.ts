import { defineConfig, type Plugin } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

const STRICT_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; style-src-attr 'none'; worker-src 'self'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none';";

const SECURITY_HEADERS = {
  'Content-Security-Policy': STRICT_CSP,
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), camera=(), microphone=(self)',
} as const;

/**
 * Hardens ggwave's Emscripten loader for strict A+ CSP:
 * 1. Skips fetch("data:...") so connect-src 'self' never logs a CSP violation.
 * 2. Replaces legacy Emscripten `new Function(...)` in createNamedFunction with
 *    computed property naming `{[name]: function(){...}}[name]` (no dynamic eval).
 */
function ggwaveCspSafeWasmPlugin(): Plugin {
  return {
    name: 'ggwave-csp-safe-wasm',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('node_modules/ggwave/ggwave.js')) {
        return null;
      }
      let patched = code;
      let changed = false;

      const outerBinaryTarget =
        'if(!wasmBinary&&(ENVIRONMENT_IS_WEB||ENVIRONMENT_IS_WORKER)){';
      if (patched.includes(outerBinaryTarget)) {
        patched = patched.replace(
          outerBinaryTarget,
          'if(!wasmBinary&&!isDataURI(wasmBinaryFile)&&(ENVIRONMENT_IS_WEB||ENVIRONMENT_IS_WORKER)){',
        );
        changed = true;
      }

      const fnRegex =
        /function createNamedFunction\(name,body\)\{name=makeLegalFunctionName\(name\);return new Function\([\s\S]*?\)\(body\)\}/;
      if (fnRegex.test(patched)) {
        patched = patched.replace(
          fnRegex,
          'function createNamedFunction(name,body){name=makeLegalFunctionName(name);return{[name]:function(){return body.apply(this,arguments)}}[name]}',
        );
        changed = true;
      }

      const invokerRegex =
        /function craftInvokerFunction\(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc\)\{[\s\S]*?var invokerFunction=new_\(Function,args1\)\.apply\(null,args2\);return invokerFunction\}/;
      if (invokerRegex.test(patched)) {
        patched = patched.replace(
          invokerRegex,
          'function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){var argCount=argTypes.length;if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and \'this\' types!")}var isClassMethodFunc=argTypes[1]!==null&&classType!==null;var needsDestructorStack=false;for(var i=1;i<argTypes.length;++i){if(argTypes[i]!==null&&argTypes[i].destructorFunction===undefined){needsDestructorStack=true;break}}var returns=argTypes[0].name!=="void";var expectedArgCount=argCount-2;var argsWired=new Array(expectedArgCount);var invokerFuncArgs=[];var destructors=[];return function(){if(arguments.length!==expectedArgCount){throwBindingError("function "+humanName+" called with "+arguments.length+" arguments, expected "+expectedArgCount+" args!")}destructors.length=0;var thisWired;invokerFuncArgs.length=isClassMethodFunc?2:1;invokerFuncArgs[0]=cppTargetFunc;if(isClassMethodFunc){thisWired=argTypes[1]["toWireType"](destructors,this);invokerFuncArgs[1]=thisWired}for(var i=0;i<expectedArgCount;++i){argsWired[i]=argTypes[i+2]["toWireType"](destructors,arguments[i]);invokerFuncArgs.push(argsWired[i])}var rv=cppInvokerFunc.apply(null,invokerFuncArgs);if(needsDestructorStack){runDestructors(destructors)}else{for(var i=isClassMethodFunc?1:2;i<argTypes.length;i++){var param=i===1?thisWired:argsWired[i-2];if(argTypes[i].destructorFunction!==null){argTypes[i].destructorFunction(param)}}}if(returns){return argTypes[0]["fromWireType"](rv)}}}',
        );
        changed = true;
      }

      if (!changed) {
        return null;
      }
      return {
        code: patched,
        map: null,
      };
    },
  };
}

export default defineConfig({
  plugins: [
    ggwaveCspSafeWasmPlugin(),
    tailwindcss(),
    VitePWA({
      strategies: 'generateSW',
      registerType: 'prompt',
      injectRegister: false,
      manifest: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webp,woff2,wasm,webmanifest}'],
        globIgnores: ['**/media/keepawake-1x1.mp4'],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        navigateFallbackDenylist: [/^\/api\//, /\.[a-z0-9]+$/i],
        runtimeCaching: [
          {
            urlPattern: /\/media\/keepawake-1x1\.mp4$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'survival-radiochat-media',
              rangeRequests: true,
              cacheableResponse: {
                statuses: [200],
              },
              plugins: [
                {
                  // Strip Range header on cache-miss fetch so CacheStorage stores the full 200 OK MP4
                  requestWillFetch: async ({ request }: { request: Request }) =>
                    request.headers.has('range')
                      ? new Request(request.url, {
                          method: request.method,
                          credentials: request.credentials,
                        })
                      : request,
                },
              ],
            },
          },
        ],
      },
    }),
  ],
  build: {
    assetsInlineLimit: 0,
    target: 'es2022',
  },
  worker: {
    format: 'es',
    plugins: () => [ggwaveCspSafeWasmPlugin()],
  },
  optimizeDeps: {
    exclude: ['@jsquash/webp', 'ggwave'],
  },
  server: {
    headers: SECURITY_HEADERS,
  },
  preview: {
    headers: SECURITY_HEADERS,
  },
});
