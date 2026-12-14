/**
 * ESLint 扁平配置（ESLint 9+）
 *
 * 目标：用最小依赖拦住「运行时红屏崩溃」这一类错误。
 * 历史上 v1.5.255 ~ v1.5.257 连续三个版本都在修同一类 bug：
 *   ReferenceError: Property 'xxx' doesn't exist
 * 成因是变量重命名后漏改引用，属于 `no-undef` / `no-redeclare` 能直接拦住的范畴。
 *
 * 使用：npm run lint        （只报错，不阻断）
 *      npm run lint:strict （把 warning 也当错误，用于新代码）
 */

import react from 'eslint-plugin-react';

const RN_GLOBALS = {
  console: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setImmediate: 'readonly',
  fetch: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  AbortController: 'readonly',
  XMLHttpRequest: 'readonly',
  FormData: 'readonly',
  Blob: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  global: 'readonly',
  process: 'readonly',
  __DEV__: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  navigator: 'readonly',
};

export default [
  {
    ignores: [
      'node_modules/**',
      'android/**',
      'ios/**',
      '.expo/**',
      'dist/**',
      'build/**',
      'coverage/**',
      'assets/bundledApi.js',
      'utils/bundledApi.js',
    ],
  },
  {
    files: ['**/*.js', '**/*.jsx'],
    plugins: { react },
    settings: { react: { version: 'detect' } },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: RN_GLOBALS,
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'warn',
    },
    rules: {
      // 让 ESLint 认识 JSX 里的组件引用。缺少这两条时，所有只出现在
      // <JSX> 中的组件都会被 no-unused-vars 误报为未使用（实测假阳性 573 条）。
      'react/jsx-uses-vars': 'error',
      'react/jsx-uses-react': 'error',

      // ---- 致命级：会直接导致红屏或逻辑静默失效 ----
      'no-undef': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-const-assign': 'error',
      'no-redeclare': 'error',
      'no-self-assign': 'error',
      'no-func-assign': 'error',
      'no-obj-calls': 'error',
      'no-sparse-arrays': 'error',
      'no-unsafe-negation': 'error',
      'no-cond-assign': 'error',
      'valid-typeof': 'error',
      'use-isnan': 'error',
      'no-async-promise-executor': 'error',
      'no-await-in-loop': 'off',

      // ---- 提示级：不阻断，但值得清理 ----
      // 已通过 eslint-plugin-react 的 jsx-uses-vars 解决 JSX 假阳性，
      // 现在可以安全开启，用于发现死代码与漏改引用。
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-extra-boolean-cast': 'warn',
    },
  },
  {
    // 测试文件运行在 Jest 环境
    files: ['**/__tests__/**/*.js', 'jest.setup.js'],
    languageOptions: {
      globals: {
        jest: 'readonly',
        require: 'readonly',
        module: 'writable',
        describe: 'readonly',
        it: 'readonly',
        test: 'readonly',
        expect: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
      },
    },
  },
  {
    // 构建脚本运行在 Node 环境
    files: ['scripts/**/*.js', 'plugins/**/*.js', 'babel.config.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        exports: 'writable',
        __dirname: 'readonly',
        __filename: 'readonly',
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
      },
    },
  },
];
