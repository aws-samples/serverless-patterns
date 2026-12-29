import typescriptParser from '@typescript-eslint/parser';

const LOOP = 'Use array methods instead of loops.';
const ASSERTION = 'Do not use type assertions other than as const. Use a typed value or a type guard.';

export default [
  {
    files: ['**/*.ts'],
    languageOptions: { parser: typescriptParser },
    rules: {
      'comma-dangle': ['error', 'never'],
      'no-empty-function': 'error',
      'no-inline-comments': 'error',
      'no-restricted-syntax': ['error',
        { selector: 'ImportNamespaceSpecifier', message: 'Use named imports, not namespace imports.' },
        { selector: "TSAsExpression:not([typeAnnotation.type='TSTypeReference'][typeAnnotation.typeName.name='const'])", message: ASSERTION },
        { selector: 'TSTypeAssertion', message: ASSERTION },
        { selector: 'TSNonNullExpression', message: 'Do not use non-null assertions. Check the value and throw.' },
        { selector: 'TSUnknownKeyword', message: 'Do not use unknown. Model the real type.' },
        { selector: 'TSAnyKeyword', message: 'Do not use any. Model the real type.' },
        { selector: 'ForStatement', message: LOOP },
        { selector: 'ForInStatement', message: LOOP },
        { selector: 'ForOfStatement', message: LOOP },
        { selector: 'WhileStatement', message: LOOP },
        { selector: 'DoWhileStatement', message: LOOP },
        { selector: 'SwitchStatement', message: 'Use a lookup object instead of switch.' }
      ],
      'padding-line-between-statements': ['error', { blankLine: 'always', prev: '*', next: 'return' }],
      quotes: ['error', 'single', { avoidEscape: true, allowTemplateLiterals: true }],
      'id-length': ['error', { min: 2, properties: 'never', exceptionPatterns: ['^_'] }]
    }
  }
];
