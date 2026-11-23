import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', '.venv/**', 'tools/**', 'src/audio/worklet/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // 契約不得用 any 繞過
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
