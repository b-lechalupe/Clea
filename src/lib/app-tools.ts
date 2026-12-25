// The one tool the assistant can use to change
// its own prompt — the prompt of the project the conversation lives in.
//
// Scope is enforced by construction, not by the schema: the
// executor takes no project argument and uses the CONVERSATION's project
//, supplied by the host for the whole turn. The model cannot
// name another project, so it cannot touch one.
import { t } from '../lib/i18n.ts'
import { useProjectsStore } from '../stores/projects.ts'
import { registerTool } from './tools.ts'

export function registerAppTools(): void {
  registerTool(
    {
      name: 'project_prompt_update',
      description:
        'Replace the system prompt of the current project. Use it when the user ' +
        'asks for a lasting change to how the assistant behaves or sounds here. ' +
        'Pass the whole new prompt — it replaces the existing one ("" clears it).',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'The full new prompt for this project.' },
        },
        required: ['content'],
      },
      // A function so the label follows the UI language at call time,
      // not the language that happened to be set when the app booted.
      activity: () => t('tools.promptUpdate'),
    },
    async (args, ctx) => {
      if (typeof args.content !== 'string') return 'project_prompt_update needs a "content" string.'
      const projects = useProjectsStore()
      await projects.setSystemPrompt(ctx.projectId, args.content)
      const name = projects.projects.find((p) => p.id === ctx.projectId)?.name ?? 'this project'
      // The history of the turn already in flight carries the OLD prompt;
      // the new one takes effect on the next request.
      return `Prompt for "${name}" updated. It applies from the next reply.`
    },
  )
}
