import { TOUR_DELAY_MS, TOUR_KEY } from './constants.js'
import { short, t } from './format.js'
import { ctx, currentLang, store } from './host.js'
import { pageTarget } from './page-route.js'
import { planOf, profileNameOf, readRecords, refusalOf } from './records.js'
import { targetsOf } from './snapshot.js'

// Once per person: a nudge to list an agent this Mac runs that isn't listed.
export const startListingTour = (notices, tours) => {
  tours.declare({ key: TOUR_KEY, kind: 'welcome' })
  ctx.effect(() => {
    const controller = new AbortController()
    let stopTour = () => {}
    let withdraw = () => {}
    const timer = setTimeout(async () => {
      try {
        await store.refresh()
        const relay = ctx.relay.snapshot()
        const targets = targetsOf(store.get().snapshot).filter((target) => !refusalOf(relay, target))
        if (targets.length === 0 || controller.signal.aborted) return
        const records = await readRecords(relay.session, targets, controller.signal)
        const pending = targets.find((target) => planOf(records[target.agent].head, records[target.agent].profile, target).action === 'list')
        if (!pending || controller.signal.aborted) return
        const name = profileNameOf(records[pending.agent].profile) || short(pending.agent)
        let shown = false
        const show = async () => {
          if (shown || tours.current() !== TOUR_KEY) return
          shown = true
          const words = currentLang()
          const picked = await notices.show(
            {
              title: t(words, 'tour.title', { name }),
              description: t(words, 'tour.body'),
              actions: [
                { id: 'list', label: t(words, 'tour.list'), prominent: true },
                { id: 'later', label: t(words, 'tour.later') },
              ],
            },
            { signal: controller.signal },
          )
          if (controller.signal.aborted) return
          tours.end(TOUR_KEY)
          if (picked === 'list') void ctx.navigation.open(pageTarget(pending.agent))
        }
        stopTour = tours.subscribe(() => void show())
        withdraw = tours.request(TOUR_KEY)
        void show()
      } catch {
        // A nudge that can't be worked out is just not shown.
      }
    }, TOUR_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
      stopTour()
      withdraw()
    }
  })
}
