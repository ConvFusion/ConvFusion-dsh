/**
 * GPU 主机的**共享类型**（宿主 `src/gpu.ts` 与浏览器 `gpu-panel.tsx` 各取所需）。
 *
 * 只放类型、不放运行时代码：宿主侧对本文件只做 `import type`（`tsconfig.json` 把
 * `src/client` 排除在编译之外，type-only 引用不会产生 emit），浏览器侧由
 * `tsconfig.client.json` 单独 emit 到 `lib/client/`，esbuild 打包时类型被擦除。
 *
 * 字段与 `ConvFusion-server/app/schemas/gpu.py` 一一对应（snake_case → camelCase 在
 * `server-client.ts` 的解析里完成，**界面不接触服务器原始字段名**）。
 */
export {};
//# sourceMappingURL=gpu-host-types.js.map