import {
  MODEL_CATALOG,
  calculateLiveSessionCost,
  calculateLiveTokenCost,
  getAvailableModels,
  getLivePricing,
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
  })

  test('calculateLiveTokenCost prices each modality separately', () => {
    // 1M of each bucket: audio 3 + 12, text 0.75 + 3.
    expect(calculateLiveTokenCost('gemini-4-live', {
      audioInTokens: 1_000_000,
      audioOutTokens: 1_000_000,
      textInTokens: 1_000_000,
      textOutTokens: 1_000_000,
    })).toBeCloseTo(18.75, 6)
    expect(calculateLiveTokenCost('gemini-4-live', { textOutTokens: 1_000 })).toBeCloseTo(0.003, 9)
    expect(calculateLiveTokenCost('gemini-4-live', {})).toBe(0)
    // A per-minute model has no token prices.
    expect(calculateLiveTokenCost('gpt-live-1', { audioInTokens: 1_000_000 })).toBe(0)
  })

  test('live models stay out of chat pickers', () => {
    const chatIds = getAvailableModels().map((model) => model.id)
    expect(chatIds).not.toContain('gpt-live-1')
    expect(chatIds).not.toContain('gemini-4-live')
    const liveIds = getAvailableModels({ kind: 'live' }).map((model) => model.id)
    expect(liveIds).toContain('gpt-live-1')
    expect(liveIds).toContain('gemini-4-live')
  })
})
