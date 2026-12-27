import { describe, expect, it } from 'bun:test'
import { cli } from '@stacksjs/cli'
import registerMobileCommands from '../../app/Commands/Mobile'

describe('mobile Buddy commands', () => {
  it('registers the physical-iPhone entry points', () => {
    const buddy = cli('buddy')
    registerMobileCommands(buddy)

    const names = buddy.commands.map(command => command.rawName)
    expect(names).toContain('build:iphone')
    expect(names).toContain('preview:iphone')
  })

  it('leaves the native build commands to Buddy', () => {
    // build:android, build:ios, and build:mobile ship with Buddy and run the
    // framework's own build actions. Registering our own would shadow them
    // with a shim that re-enters `bun run build:ios`, which is this repo's
    // script for `./buddy build:ios` — an infinite loop.
    const buddy = cli('buddy')
    registerMobileCommands(buddy)

    const names = buddy.commands.map(command => command.rawName)
    expect(names).not.toContain('build:android')
    expect(names).not.toContain('build:ios')
    expect(names).not.toContain('build:mobile')
  })

  it('does not shadow a command supplied by a newer Buddy release', () => {
    const buddy = cli('buddy')
    buddy.command('preview:iphone', 'Framework iPhone preview')
    registerMobileCommands(buddy)

    expect(buddy.commands.filter(command => command.rawName === 'preview:iphone')).toHaveLength(1)
  })

  it('takes the native mobile runtime from npm, not a vendored copy', async () => {
    const packageJson = await Bun.file(new URL('../../package.json', import.meta.url)).json()
    const projectRoot = new URL('../../', import.meta.url).pathname
    const clientSources: string[] = []
    for await (const path of new Bun.Glob('resources/**/*.{stx,ts}').scan({ cwd: projectRoot, absolute: true }))
      clientSources.push(await Bun.file(path).text())

    // @stacksjs/mobile bundles Craft's browser runtime and is shipped with
    // `stacks`, so resolving the published package from node_modules is enough
    // for a web build, an STX client bundle, and a native WebView alike.
    // Nothing may reach back into storage/framework.
    const resolvedMobile = Bun.resolveSync('@stacksjs/mobile', projectRoot)
    expect(packageJson.dependencies.stacks).toBeString()
    expect(resolvedMobile).toContain('/node_modules/@stacksjs/mobile/')
    expect(resolvedMobile).not.toContain('storage/framework/core')
    expect(clientSources.some(source => source.includes("from '@stacksjs/mobile'"))).toBe(true)
    expect(clientSources.every(source => !source.includes('storage/framework/core'))).toBe(true)
  })

  it('exposes the local-server signed-in iOS journey without adding credentials to package scripts', async () => {
    const packageJson = await Bun.file(new URL('../../package.json', import.meta.url)).json()

    expect(packageJson.scripts['test:e2e:ios:signed']).toContain('MOBILE_E2E_SIGNED_IN=true')
    expect(packageJson.scripts['test:e2e:ios:signed']).not.toContain('MOBILE_E2E_PASSWORD=')
  })

  it('keeps recording behind a real location sample', async () => {
    const recordView = await Bun.file(new URL('../../resources/views/record.stx', import.meta.url)).text()
    const locationButton = await Bun.file(new URL('../../resources/components/NativeLocationPermissionButton.stx', import.meta.url)).text()

    // Craft's generic permission bridge does not currently report Android
    // location correctly, so anything needing a fix asks the dedicated
    // location bridge for a real sample instead.
    //
    // Recording does that itself, when Start is pressed — which is the moment
    // the request explains itself. The page used to front-load a permission
    // card to do it first; that card is gone, and this guarantee is not.
    expect(await Bun.file(new URL('../../resources/composables/useRecorder.ts', import.meta.url)).text()).toContain('withLocationRequestTimeout(location.getCurrentPosition')
    expect(locationButton).toContain('withLocationRequestTimeout(location.getCurrentPosition')
    expect(recordView).not.toContain('<NativePermissionButton')
  })

  it('keeps Android fallback tabs as document navigation while preserving the iOS session', async () => {
    const nativeTabs = await Bun.file(new URL('../../resources/components/NativeTabItem.stx', import.meta.url)).text()

    expect(nativeTabs).toContain('href="{{ href }}"')
    expect(nativeTabs).not.toContain('data-stx-link')
    expect(nativeTabs).toContain("import { device, isNativeMobile } from '@stacksjs/mobile'")
    expect(nativeTabs).toContain('device.isIOS()')
    expect(nativeTabs).toContain('@click="followTab"')
    expect(nativeTabs).toContain('navigate(href)')
  })
})
