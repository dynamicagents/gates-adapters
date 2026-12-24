/**
 * What the devkit checkers read here, a section per checker. The checkers are
 * the `@dynamicagents/devkit` devDependency; its README is the home of every
 * key below. This file is only what is this repository's.
 */
export default {
  references: {
    scan: ["src", "test"],
    loose: ["README.md", "wrangler.jsonc"]
  },

  exports: {
    // One subpath per adapter and no barrel, so a gate's bundle holds only the
    // adapter it imports.
    forbidRootExport: true
  }
};
