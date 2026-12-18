/**
 * Bot 身份表单：名称与头像。
 *
 * 头像来源分三类，数据都落在 member.avatar：
 * - 内置预设：{ preset, background }，来自 avatars.json（emoji/默认头像）
 * - 品牌头像：{ preset: 'brand', brand }，brand 为本地智能体注册表 id；
 *   列表直接从 /api/agents（store.agents）派生，品牌图由 core/brands.js 查 brands.json，
 *   没有收录品牌图的条目按 AgentIcon 的规则用名称首字兜底
 * - null：跟随当前本地智能体（旧数据保持原样）
 *
 * 新建向导第一步与 Bot 页的身份编辑共用这个组件，避免两处可选头像不一致。
 */
import { useEffect } from '../vendor/preact-hooks.module.mjs'
import { html } from '../ui/html.js'
import { t } from '../ui/i18n.js'
import { store, loadAgents } from '../core/store.js'
import { useStore } from '../core/hooks.js'
import { brandOf } from '../core/brands.js'
import { Avatar, avatarPresets, DefaultAvatarMark } from '../ui/blocks.js'

/** 当前 avatar 是否选中了某个本地智能体的品牌头像 */
export const isBrandAvatar = (avatar, registryId) => avatar?.preset === 'brand' && avatar.brand === registryId

export function IdentityFields({ name, onName, avatar, onAvatar, brand = null, nameId = 'wz-name', nameTestId = 'wizard-name' }) {
  // 订阅智能体目录，/api/agents 返回后重新渲染品牌头像列表
  useStore(() => JSON.stringify(store.agents.map((agent) => [agent.registryId, agent.name])))
  useEffect(() => {
    if (!store.agentsLoaded) loadAgents()
  }, [])

  const agents = store.agents
  return html`<div class="stack">
    <div class="field">
      <label for=${nameId}>${t.wizard.name}</label>
      <input
        id=${nameId}
        class="input"
        data-testid=${nameTestId}
        value=${name}
        onInput=${(event) => onName(event.target.value)}
        placeholder=${t.wizard.namePlaceholder}
        maxlength="40"
        autocomplete="off"
      />
    </div>
    <div class="field">
      <span class="label">${t.avatar.title}</span>
      <div class="avatar-preview"><${Avatar} name=${name || 'Bot'} avatar=${avatar} brand=${brand} size=${64} fallback="default" /></div>
      <div class="avatar-picker" role="group" aria-label=${t.avatar.title}>
        ${avatarPresets.map(
          (item) => html`<button
            type="button"
            key=${item.preset}
            class="avatar-choice"
            style=${`--avatar-bg:${item.background}`}
            aria-label=${item.label}
            aria-pressed=${String(avatar?.preset === item.preset)}
            data-testid=${`avatar-${item.preset}`}
            onClick=${() => onAvatar({ preset: item.preset, background: item.background })}
          >${item.preset === 'default'
            ? html`<span class="avatar-choice-default"><${DefaultAvatarMark} /></span>`
            : item.glyph}</button>`,
        )}
      </div>
    </div>
    <div class="field">
      <span class="label">${t.avatar.brandTitle}</span>
      <div class="muted">${t.avatar.brandHint}</div>
      <div class="avatar-picker avatar-brand-picker" role="group" aria-label=${t.avatar.brandTitle}>
        ${agents.length
          ? agents.map(
              (agent) => html`<button
                type="button"
                key=${agent.registryId}
                class="avatar-choice avatar-brand-choice"
                title=${agent.name || agent.registryId}
                aria-label=${agent.name || agent.registryId}
                aria-pressed=${String(isBrandAvatar(avatar, agent.registryId))}
                data-testid=${`avatar-brand-${agent.registryId}`}
                onClick=${() => onAvatar({ preset: 'brand', brand: agent.registryId })}
              ><${Avatar} name=${agent.name || agent.registryId} size=${40} brand=${brandOf(agent.registryId)} /></button>`,
            )
          : html`<span class="muted">${store.agentsError ? t.common.errorText : t.common.loading}</span>`}
      </div>
    </div>
  </div>`
}
