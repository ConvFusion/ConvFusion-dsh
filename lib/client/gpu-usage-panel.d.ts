/**
 * ConvFusion 2.0 — GPU 主机的**资源探测**面板（浏览器侧）
 *
 * 一个按钮 + 一份快照：CPU / 内存 / 每张卡的利用率与显存。数据来自宿主
 * `gpu/workspace-usage`（宿主经用户自己的 ssh-config 进容器读 `/proc` 与 `nvidia-smi`）。
 *
 * ## 三条纪律
 *
 * 1. **不猜**：某一项是 `null` 就显示「不可用」，绝不画 0（0% 与"读不到"是两个结论）；
 * 2. **不缓存**：点一次探一次（资源是**即时**状态，缓存出来的数字会误导启动决策）；
 * 3. **不阻塞**：探测期间按钮变成「正在探测…」并可重复点（进行中的请求不会叠加）；
 *    组件卸载时中断请求，避免更新已卸载的组件。
 */
import React from 'react';
import type { Translate } from './i18n/index.js';
import type { SettingsSend } from './settings.js';
export interface GpuUsagePanelProps {
    hostId: string;
    hostName: string;
    send: SettingsSend;
    t: Translate;
}
export declare function GpuUsagePanel({ hostId, hostName, send, t }: GpuUsagePanelProps): React.JSX.Element;
