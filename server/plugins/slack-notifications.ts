import { notifySlackFeedbackCreated } from '../lib/integrations/slack-notifications'

export default defineNitroPlugin((nitroApp) => {
  onDomainEvent(nitroApp, 'feedback.created', async (domainEvent, context) => {
    try {
      await notifySlackFeedbackCreated({
        orgId: domainEvent.orgId,
        postId: domainEvent.data.feedbackId,
        requestOrigin: context?.requestOrigin,
      })
    } catch (err) {
      console.error('[slack] feedback.created listener failed', err)
    }
  })
})
