import {
  MODEL_CATALOG,
  MODEL_DOLLAR_COSTS,
  calculateLiveSessionCost,
  calculateLiveTokenCost,
  getAvailableModels,
  getLivePricing,
  getModelDollarCosts,
  getModelEntry,
  getModelKind,
  isLiveModel,
} from '../index'

describe('live model catalog', () => {
  test('describes gpt-live-1 as a live model with per-minute pricing', () => {
    expect(MODEL_CATALOG['gpt-live-1'].kind).toBe('live')
    expect(getModelKind('gpt-live-1')).toBe('live')
    expect(isLiveModel('gpt-live-1')).toBe(true)
    expect(calculateLiveSessionCost('gpt-live-1', 90)).toBeCloseTo(0.075)
  })

  test('describes gpt-live-1.1 as the successor live model at the same rates', () => {
    const entry = getModelEntry('gpt-live-1.1')
    expect(entry?.kind).toBe('live')
    expect(entry?.provider).toBe('openai')
    expect(entry?.apiModel).toBe('gpt-live-1.1')
    expect(entry?.displayName).toBe('GPT-Live 1.1')
    expect(entry?.usdPerMinute).toBe(0.05)
    expect(entry?.usdPerMinuteStandby).toBe(0.02)
    expect(entry?.generation).toBe('current')
    // 60 s active + 30 s standby, same split as GPT-Live 1.
    expect(calculateLiveSessionCost('gpt-live-1.1', 90, 30)).toBeCloseTo(0.06, 6)
    // Its per-token bucket exists so the catalog shape is complete, at zero:
    // the minute rate is the bill.
    expect(MODEL_DOLLAR_COSTS['gpt-live-1.1']).toEqual({
      inputPerMillion: 0,
      cacheWritePerMillion: 0,
      cachedInputPerMillion: 0,
      outputPerMillion: 0,
    })
    // GPT-Live 1 stays, unchanged: SDK callers still pass it by name.
    expect(MODEL_CATALOG['gpt-live-1'].apiModel).toBe('gpt-live-1')
    expect(MODEL_CATALOG['gpt-live-1'].usdPerMinute).toBe(0.05)
  })

  test('bills GPT-Live standby seconds at the standby rate', () => {
    expect(MODEL_CATALOG['gpt-live-1'].usdPerMinuteStandby).toBe(0.02)
    // 60 s active + 30 s in standby.
    expect(calculateLiveSessionCost('gpt-live-1', 90, 30)).toBeCloseTo(0.06, 6)
    // All standby.
    expect(calculateLiveSessionCost('gpt-live-1', 60, 60)).toBeCloseTo(0.02, 6)
    // Standby can never exceed the session total, and negative time is ignored.
    expect(calculateLiveSessionCost('gpt-live-1', 30, 90)).toBeCloseTo(30 / 60 * 0.02, 6)
    expect(calculateLiveSessionCost('gpt-live-1', 30, -10)).toBeCloseTo(30 / 60 * 0.05, 6)
    // A model without a standby rate bills every second at its only rate.
    expect(calculateLiveSessionCost('gpt-6-sol', 60, 30)).toBe(0)
  })

  test('describes gemini-4-live as a Google live model billed by token', () => {
    const entry = MODEL_CATALOG['gemini-4-live']
    expect(entry.kind).toBe('live')
    expect(entry.provider).toBe('google')
    // Token-priced live models must not also carry a per-minute rate: the meter
    // picks its path off `livePricing`, and a flat rate would double-charge.
    expect(entry.usdPerMinute).toBeUndefined()
    expect(calculateLiveSessionCost('gemini-4-live', 60)).toBe(0)
    expect(getModelKind('gemini-4-live')).toBe('live')
    expect(isLiveModel('gemini-4-live')).toBe(true)
  })

  test('token prices work out to the per-minute figures the catalog documents', () => {
    const pricing = getLivePricing('gemini-4-live')
    expect(pricing).toBeDefined()
    // Gemini streams audio at 25 tokens/second, so a minute is 1,500 tokens.
    const audioInPerMinute = (1_500 / 1_000_000) * pricing!.audioInPerMillion
    const audioOutPerMinute = (1_500 / 1_000_000) * pricing!.audioOutPerMillion
    expect(audioInPerMinute).toBeCloseTo(0.0045, 6)
    expect(audioOutPerMinute).toBeCloseTo(0.018, 6)
    // Text output is Google's $4.50/1M — the bucket thinking tokens bill into,
    // so a wrong number here charges every session below cost (SHO-680).
    expect(pricing!.textInPerMillion).toBe(0.75)
    expect(pricing!.textOutPerMillion).toBe(4.5)
  })

  test('the dollar-cost table the seeder reads matches the live card', () => {
    // `seed-db-models.ts` writes `outputPerMillion` from this table, so a stale
    // number here reverts a hand-corrected `model_definitions` row on reseed.
    expect(getModelDollarCosts('gemini-4-live').outputPerMillion).toBe(4.5)
    expect(getModelDollarCosts('gemini-4-live').inputPerMillion).toBe(0.75)
  })

  test('every token-billed live model seeds the text buckets the meter charges', () => {
    // SHO-680: `gemini-4-live` shipped `textOutPerMillion: 3.00` against
    // Google's $4.50, so the meter billed every text and thinking token 20%
    // below cost and the seeded `model_definitions` row repeated the number.
    // These two tables must agree for every token-billed live model, not just
    // the one this card fixed: the row's input/output is display, the live card
    // is the bill, and a seeded row that disagrees misleads whoever corrects it.
    const tokenBilled = Object.keys(MODEL_CATALOG).filter((id) => isLiveModel(id) && getLivePricing(id))
    expect(tokenBilled).toContain('gemini-4-live')
    for (const id of tokenBilled) {
      const pricing = getLivePricing(id)!
      const costs = getModelDollarCosts(getModelEntry(id)!.billingModel)
      expect({ id, textIn: costs.inputPerMillion, textOut: costs.outputPerMillion }).toEqual({
        id,
        textIn: pricing.textInPerMillion,
        textOut: pricing.textOutPerMillion,
      })
    }
  })

  test('calculateLiveTokenCost prices each modality separately', () => {
    // 1M of each bucket: audio 3 + 12, text in 0.75, text out 4.50.
    expect(calculateLiveTokenCost('gemini-4-live', {
      audioInTokens: 1_000_000,
      audioOutTokens: 1_000_000,
      textInTokens: 1_000_000,
      textOutTokens: 1_000_000,
    })).toBeCloseTo(20.25, 6)
    expect(calculateLiveTokenCost('gemini-4-live', { textOutTokens: 1_000 })).toBeCloseTo(0.0045, 9)
    // A session that emits 1M output-text tokens (thinking included) costs its
    // full $4.50 — not the $3.00 that billed 20% under cost.
    expect(calculateLiveTokenCost('gemini-4-live', { textOutTokens: 1_000_000 })).toBeCloseTo(4.5, 9)
    expect(calculateLiveTokenCost('gemini-4-live', {})).toBe(0)
    // A per-minute model has no token prices.
    expect(calculateLiveTokenCost('gpt-live-1', { audioInTokens: 1_000_000 })).toBe(0)
  })

  test('live models stay out of chat pickers', () => {
    const chatIds = getAvailableModels().map((model) => model.id)
    expect(chatIds).not.toContain('gpt-live-1')
    expect(chatIds).not.toContain('gpt-live-1.1')
    expect(chatIds).not.toContain('gemini-4-live')
    const liveIds = getAvailableModels({ kind: 'live' }).map((model) => model.id)
    expect(liveIds).toContain('gpt-live-1')
    expect(liveIds).toContain('gpt-live-1.1')
    expect(liveIds).toContain('gemini-4-live')
  })
})
