/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "game-no-react",
      comment:
        "PixiJS 계층은 React를 모릅니다. UI 연동이 필요하면 core/store를 통해 상태를 구독하세요.",
      severity: "error",
      from: { path: "^apps/room/src/game/" },
      // to.path는 해석된 경로(pnpm: node_modules/.pnpm/react@x/node_modules/react/index.js)에 맞춘다.
      // 예전 "^react…"는 해석 경로와 맞지 않아 아무것도 잡지 못했다(#58 HN-15).
      // react·react-dom·react-* 패키지. 중첩 반복이 있는 정규식은 depcruise가 unsafe로 거부한다.
      to: { dependencyTypes: ["npm"], path: "node_modules/(\\.pnpm/)?react[-@/]" },
    },
    {
      name: "protocol-single-source",
      comment:
        "메시지 타입은 packages/shared/protocol에 추가하고 양쪽에서 import하세요.",
      severity: "error",
      from: { path: "^apps/" },
      to: { path: "^apps/.+/protocol/" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    moduleSystems: ["es6", "cjs"],
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
};
