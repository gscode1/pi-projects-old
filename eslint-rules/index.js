// Project ESLint rules that turn design invariants into lint errors (plan §5 toolchain table).

/** Direct reads of the real clock. projectd reads time only through `Clock` (04 §8.1, D60). */
const noDirectTime = {
  meta: {
    type: "problem",
    docs: { description: "Ban direct clock reads; use the injected Clock (04 §8.1)" },
    schema: [],
    messages: {
      banned: "Direct time read `{{what}}` is banned in projectd outside src/clock; use the injected Clock (04 §8.1).",
    },
  },
  create(context) {
    const calls = new Map([
      ["Date.now", "Date.now()"],
      ["performance.now", "performance.now()"],
      ["globalThis.performance.now", "performance.now()"],
      ["process.hrtime", "process.hrtime()"],
      ["process.hrtime.bigint", "process.hrtime.bigint()"],
      ["process.uptime", "process.uptime()"],
    ]);
    const name = (node) => {
      if (node.type === "Identifier") return node.name;
      if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
        const obj = name(node.object);
        return obj === undefined ? undefined : `${obj}.${node.property.name}`;
      }
      return undefined;
    };
    return {
      CallExpression(node) {
        const n = name(node.callee);
        if (n === undefined) return;
        if (calls.has(n)) context.report({ node, messageId: "banned", data: { what: calls.get(n) } });
        if (n === "Date") context.report({ node, messageId: "banned", data: { what: "Date()" } });
      },
      NewExpression(node) {
        if (name(node.callee) === "Date" && node.arguments.length === 0) {
          context.report({ node, messageId: "banned", data: { what: "new Date()" } });
        }
      },
    };
  },
};

const TESTING_SOURCE = /(^|\/)testing(\/|$)|(^|\/)fault\/(driver|spec)(\.ts)?$|^@pp\/(faux|chaos)(\/|$)/;

/** Test hooks are imported only inside `if (__PP_TEST__)`, so a release build drops them (04 §8.6, D53). */
const testingImportGuard = {
  meta: {
    type: "problem",
    docs: { description: "Import testing modules only via dynamic import inside if (__PP_TEST__)" },
    schema: [],
    messages: {
      static: "Static import of a testing module ('{{src}}'); use `if (__PP_TEST__) { await import(...) }` (04 §8.6).",
      unguarded: "Dynamic import of a testing module ('{{src}}') outside `if (__PP_TEST__)` (04 §8.6).",
    },
  },
  create(context) {
    const check = (node) => {
      const src = node.source && node.source.type === "Literal" ? node.source.value : undefined;
      if (typeof src === "string" && TESTING_SOURCE.test(src)) {
        context.report({ node, messageId: "static", data: { src } });
      }
    };
    const guarded = (node) => {
      let child = node;
      for (let p = node.parent; p; child = p, p = p.parent) {
        if (
          p.type === "IfStatement" &&
          p.consequent === child &&
          p.test.type === "Identifier" &&
          p.test.name === "__PP_TEST__"
        ) {
          return true;
        }
      }
      return false;
    };
    return {
      ImportDeclaration: check,
      ExportAllDeclaration: check,
      ExportNamedDeclaration: check,
      ImportExpression(node) {
        const src = node.source.type === "Literal" ? node.source.value : undefined;
        if (typeof src !== "string") {
          return;
        }
        if (TESTING_SOURCE.test(src) && !guarded(node)) {
          context.report({ node, messageId: "unguarded", data: { src } });
        }
      },
    };
  },
};

export default {
  meta: { name: "eslint-plugin-pp" },
  rules: { "no-direct-time": noDirectTime, "testing-import-guard": testingImportGuard },
};
