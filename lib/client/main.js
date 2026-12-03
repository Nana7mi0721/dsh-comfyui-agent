/**
 * 客户端入口模块。
 *
 * 组合设置页与工作台面板，并注册到 Cordis slots。
 */
function createClientModule() {
  const createSettingsPage = createSettingsModule({ React, h, NS })
  const createPanel = createPanelModule({ React, h })

  const Panel = createPanel()

  /** 需要的 Cordis 服务。 */
  const inject = ['slots', 'locale', 'remote', 'remote.settings']

  /**
   * 注册设置页。
   * @param {any} ctx - client 插件上下文。
   * @returns {void}
   */
  function apply(ctx) {
    ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        {
          name: 'settings.section',
          id: 'comfyui',
          order: 20,
          label: () => 'ComfyUI',
        },
        createSettingsPage(ctx),
      ),
    )
    ctx.slots.inject('shell.overlay', () =>
      ctx.slots.register({ name: 'shell.overlay', id: 'comfyui-panel' }, Panel),
    )
  }

  return { apply, inject }
}
