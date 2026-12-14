import { fileURLToPath, URL } from 'node:url'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const backend = `http://127.0.0.1:${process.env.GAME_REQ_PORT || 3000}`

// https://vitejs.dev/config/
export default defineConfig(() => {
    return {
        plugins: [vue()],
        resolve: {
            alias: {
                '@': fileURLToPath(new URL('./src', import.meta.url))
            }
        },
        css: {
            preprocessorOptions: {
                scss: {}
            }
        },
        base: './',
        build: {
            outDir: './server/dist',
            rollupOptions: {
                input: {
                    main: fileURLToPath(new URL('./index.html', import.meta.url)),
                    checkinCredential: fileURLToPath(new URL('./checkin-credential.html', import.meta.url))
                },
                output: { onlyExplicitManualChunks: true }
            }
        },
        // vite 配置
        define: {
            __Admin_VERSION__: JSON.stringify(version)
        },
        server: {
            host: '127.0.0.1',
            port: 5173, // 可选：指定端口号
            strictPort: false, // 如果端口被占用，自动尝试下一个可用端口
            proxy: {
                '/api': backend,
                '/upload': backend,
                '/restart': backend,
                '/ws': { target: backend, ws: true }
            }
        }
    }
})
