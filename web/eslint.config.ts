import { globalIgnores } from 'eslint/config'
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript'
import pluginVue from 'eslint-plugin-vue'
import pluginOxlint from 'eslint-plugin-oxlint'
import skipFormatting from 'eslint-config-prettier/flat'

// To allow more languages other than `ts` in `.vue` files, uncomment the following lines:
// import { configureVueProject } from '@vue/eslint-config-typescript'
// configureVueProject({ scriptLangs: ['ts', 'tsx'] })
// More info at https://github.com/vuejs/eslint-config-typescript/#advanced-setup

export default defineConfigWithVueTs(
  {
    name: 'app/files-to-lint',
    files: ['**/*.{vue,ts,mts,tsx}'],
  },

  {
    // UI write boundaries: the components, hotkeys, and tools may read the
    // document through `useDocumentReader`, but every persisted write goes
    // through the application entry points — semantic actions
    // (`dispatchAction`, see src/application/actions.ts), the prepared-
    // command commit for raster-backed gestures
    // (src/application/commit.ts), or the shared rename/adoption
    // transitions. The write document store, the command stack,
    // individual command constructors, and direct job submission are
    // off-limits here. Self-checks, graphics fixtures, startup restore,
    // and the application modules themselves stay outside this
    // restriction.
    name: 'app/ui-write-boundaries',
    files: ['src/components/**', 'src/hotkeys/**', 'src/tools/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/composables/useDocumentStore'],
              message:
                'Read via composables/useDocumentReader; write via dispatchAction / the application transitions.',
            },
            {
              group: ['**/composables/useCommandStack'],
              message: 'Document edits go through dispatchAction; raster-backed commits through application/commit.',
            },
            {
              group: ['**/composables/use*Command'],
              message: 'Command construction is application-internal; dispatch actions instead.',
            },
            {
              group: ['**/composables/useJobsStore'],
              importNames: ['submitGenerate', 'submitRedraw', 'submitSelectionBboxRedraw'],
              message: 'Submit generation intents via dispatchAction (job-generate / job-redraw).',
            },
          ],
        },
      ],
    },
  },

  globalIgnores(['**/dist/**', '**/dist-ssr/**', '**/coverage/**']),

  ...pluginVue.configs['flat/essential'],
  vueTsConfigs.recommended,

  ...pluginOxlint.buildFromOxlintConfigFile('.oxlintrc.json'),

  skipFormatting,
)
