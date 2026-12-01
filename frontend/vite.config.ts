import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Vite loads .env for `vite` (development) and .env.staging for
  // `vite --mode staging`. Only variable names are reported, never values.
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const required = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'];
  if (process.env.RENDER === 'true') required.push('VITE_API_BASE');
  const missing = required.filter((name) => !env[name]?.trim());

  if (missing.length) {
    if (process.env.RENDER === 'true') {
      throw new Error(`Missing Render frontend settings: ${missing.join(', ')}`);
    }
    const file = mode === 'development' ? '.env' : `.env.${mode}`;
    console.warn(
      `[vite] Missing ${missing.join(', ')} for mode "${mode}". Add them to ${file}; see .env.example and .env.staging.example.`
    );
  }

  return {
    plugins: [react()],
    server: {
      port: 3000,
      proxy: {
        '/api': {
          target: 'http://localhost:5000',
          changeOrigin: true,
        },
        '/media': {
          target: 'http://localhost:5000',
          changeOrigin: true,
        },
      },
    },
  };
});
