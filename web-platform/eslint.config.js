export default [{
  files:["public/js/taxonomy-app.js","public/js/taxonomy-render-security.js","tests/taxonomy_render_security.test.mjs","scripts/test-preflight.mjs","tests/test_preflight.test.mjs"],
  languageOptions:{ecmaVersion:"latest",sourceType:"module",globals:{
    Blob:"readonly",URL:"readonly",console:"readonly",document:"readonly",process:"readonly",setTimeout:"readonly",window:"readonly",
  }},
  rules:{
    eqeqeq:["error","always",{null:"ignore"}],"no-duplicate-imports":"error","no-eval":"error",
    "no-implied-eval":"error","no-new-func":"error","no-undef":"error","no-unreachable":"error",
    "no-unused-vars":["error",{argsIgnorePattern:"^_",varsIgnorePattern:"^_"}],
  },
}];
