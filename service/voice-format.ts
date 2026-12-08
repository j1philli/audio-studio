/**
 * The one place that says how generated voice is requested and stored (DEV-48).
 *
 * Every generated line (Fish, and the OpenAI/xAI/runtime providers) is converted by `processMedia` to a
 * mono PCM16 WAV at `VOICE_RATE` and kept as `<job>.wav`. Lines already stored keep their own rate: every
 * reader (renders, span splices, name clips, line checks, the app's download check and its 44.1 kHz
 * normalization) takes the rate from the file, so one episode may mix 24 kHz and 44.1 kHz lines.
 *
 * Changing these values changes only lines generated afterwards; nothing already stored is converted, and
 * no episode, version or take-reuse key depends on them.
 */

/** Sample rate (Hz) of a stored generated voice line. DEV-48: 44.1 kHz (24 kHz before), the mix clock's rate. */
export const VOICE_RATE: number = 44100;

/**
 * What the Fish HTTP API path asks Fish for (`format`, plus `sample_rate` when set). The MCP path sends the
 * live tool schema's own defaults, so its arguments (and take-reuse keys) do not change with this.
 */
export const FISH_API_AUDIO: {format: 'mp3' | 'wav'; sample_rate?: number} = {format: 'wav', sample_rate: VOICE_RATE};
