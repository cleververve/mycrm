// Только то, что ловит ошибки: оформление — дело ревью, а типы проверяет tsc. Намеренное нарушение отключается построчно, с причиной
// после `--`: лишнее отключение — тоже ошибка. Зависимости `useAsync` (`src/hooks.ts`) линтер не проверяет: их выбирают по содержанию.
import parser from '@typescript-eslint/parser';
import hooks from 'eslint-plugin-react-hooks';

export default [
  { ignores: ['dist/'] },
  {
    files: ['src/**/*.{ts,tsx}', 'scripts/*.mjs', '*.{ts,js}'],
    languageOptions: { parser },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { 'react-hooks': hooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'array-callback-return': 'error',
      'no-async-promise-executor': 'error',
      'no-constant-binary-expression': 'error',
      'no-constant-condition': 'error',
      'no-loss-of-precision': 'error',
      'no-self-assign': 'error',
      'no-self-compare': 'error',
      'no-template-curly-in-string': 'error',
      'no-unmodified-loop-condition': 'error',
      'no-unreachable-loop': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-optional-chaining': 'error',
      'use-isnan': 'error',
    },
  },
];
