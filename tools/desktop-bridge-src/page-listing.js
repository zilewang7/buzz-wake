import { AGENTS_PAGE } from './constants.js'
import { short, t } from './format.js'
import { React, ctx, h, ui, useLang, useRelay } from './host.js'
import { ListingDialog } from './listing-dialog.js'
import { planOf, profileNameOf, readRecords, refusalOf } from './records.js'
import { targetsOf } from './snapshot.js'
import { Section } from './ui-common.js'

// Whether the agent shows on your Agents page, with List, Unlist or Create.
export const ListingCard = ({ profile }) => {
  const words = useLang()
  const relay = useRelay()
  const [record, setRecord] = React.useState(null)
  const [readError, setReadError] = React.useState('')
  const [dialog, setDialog] = React.useState(null)
  const target = React.useMemo(() => targetsOf({ profiles: [profile] })[0] ?? null, [profile])
  const key = target ? `${target.agent}:${target.owner}` : ''

  const load = React.useCallback(
    async (signal) => {
      if (!relay.session || !target) return
      try {
        setRecord((await readRecords(relay.session, [target], signal))[target.agent])
        setReadError('')
      } catch (error) {
        if (!signal?.aborted) setReadError(error?.message || String(error))
      }
    },
    // `key` stands for `target`, which is new on every snapshot read.
    [relay.session, key],
  )
  React.useEffect(() => {
    setRecord(null)
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  if (!target) return null
  const name = profileNameOf(record?.profile) || short(target.agent)
  const refusal = refusalOf(relay, target)
  const plan = record ? planOf(record.head, record.profile, target) : null
  const state = !record
    ? readError
      ? t(words, 'list.readFailed', { error: readError })
      : t(words, 'list.checking')
    : plan.action === 'restore'
      ? t(words, 'list.listed')
      : plan.action === 'list'
        ? t(words, 'list.unlisted')
        : plan.action === 'create'
          ? t(words, 'list.missing')
          : t(words, `reason.${plan.reason}`, plan)
  const actions =
    plan && plan.action !== 'none'
      ? h(
          'span',
          { style: { display: 'inline-flex', gap: 'var(--space-1)' } },
          plan.action === 'restore'
            ? h(ui.Button, { size: 'sm', variant: 'ghost', onClick: () => void ctx.navigation.open(AGENTS_PAGE) }, t(words, 'action.view'))
            : null,
          h(
            ui.Button,
            {
              size: 'sm',
              variant: plan.action === 'restore' ? 'subtle' : 'prominent',
              disabled: Boolean(refusal),
              title: refusal ? t(words, refusal.code, refusal.params) : undefined,
              onClick: () => setDialog({ plan, head: record.head }),
            },
            t(words, `action.${plan.action}`),
          ),
        )
      : null
  return h(
    Section,
    { title: t(words, 'list.title') },
    h(
      ui.SettingsGroup,
      null,
      h(ui.PreferenceRow, {
        title: state,
        subtitle: refusal && plan && plan.action !== 'none' ? t(words, refusal.code, refusal.params) : undefined,
        trailing: actions,
      }),
    ),
    dialog
      ? h(ListingDialog, {
          plan: dialog.plan,
          head: dialog.head,
          target,
          name,
          onClose: () => setDialog(null),
          onDone: () => {
            setDialog(null)
            void load()
          },
        })
      : null,
  )
}
