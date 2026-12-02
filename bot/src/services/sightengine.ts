
import axios from 'axios';
import crypto from 'crypto';
import { supabase } from '../supabase';

interface SightengineResponse {
  status: string;
  request: {
    id: string;
    timestamp: number;
    operations: number;
  };
  type: {
    ai_generated: number;
    ai_generators?: Record<string, unknown>;
  };
  media: {
    id: string;
    uri: string;
  };
}

export interface SightengineScores {
  synthetic: number;
  human: number;
}

/**
 * Validate a Sightengine response before any score is read from it.
 * The genai model returns its probability under `type.ai_generated`
 * (0..1, probability the image is AI-generated); there is no `scores`
 * object. A non-success status, or a missing / non-numeric /
 * out-of-range ai_generated value, throws: an invalid response is a
 * provider failure and must never be turned into a verdict (previously,
 * a missing score produced `undefined`, failed both thresholds, and
 * returned a fabricated LOW).
 *
 * The validated value is returned in the internal shape the rest of
 * the bot already uses: synthetic = type.ai_generated and
 * human = 1 - synthetic.
 */
export function validateSightengineScores(data: unknown): SightengineScores {
  if (!data || typeof data !== 'object') {
    throw new Error('Sightengine returned an invalid response');
  }
  const record = data as { status?: unknown; type?: unknown };
  if (record.status !== 'success') {
    throw new Error('Sightengine returned a non-success response');
  }
  if (!record.type || typeof record.type !== 'object') {
    throw new Error('Sightengine response is missing type.ai_generated');
  }
  const aiGenerated = (record.type as Record<string, unknown>).ai_generated;
  if (typeof aiGenerated !== 'number' || !Number.isFinite(aiGenerated) || aiGenerated < 0 || aiGenerated > 1) {
    throw new Error('Sightengine response is missing type.ai_generated');
  }
  return { synthetic: aiGenerated, human: 1 - aiGenerated };
}

/** Compute the verdict from an already-received response, validating first. */
export function interpretSightengineResult(data: SightengineResponse): {
  score: number;
  risk_level: 'HIGH' | 'MEDIUM' | 'LOW';
  confidence: number;
} {
  const scores = validateSightengineScores(data);

  let riskLevel: 'HIGH' | 'MEDIUM' | 'LOW';
  if (scores.synthetic >= 0.8) {
    riskLevel = 'HIGH';
  } else if (scores.synthetic >= 0.5) {
    riskLevel = 'MEDIUM';
  } else {
    riskLevel = 'LOW';
  }

  return {
    score: scores.synthetic,
    risk_level: riskLevel,
    confidence: Math.max(scores.synthetic, scores.human)
  };
}

export async function detectDeepfake(imageBuffer: Buffer): Promise<{
  score: number;
  risk_level: 'HIGH' | 'MEDIUM' | 'LOW';
  confidence: number;
  raw_response: SightengineResponse;
}> {
  const apiKey = process.env.SIGHTENGINE_API_KEY;
  const apiSecret = process.env.SIGHTENGINE_API_SECRET;

  if (!apiKey || !apiSecret) {
    throw new Error('Sightengine API credentials not configured');
  }

  let data: SightengineResponse;
  try {
    // Sightengine's check.json expects multipart/form-data with the image
    // as a file field named `media`. A JSON body (axios's default for a
    // plain object) does not match a declared form encoding and is
    // rejected with argument_error 1041, so build a real form instead and
    // let axios set the multipart Content-Type with its boundary.
    const form = new FormData();
    form.append('media', new Blob([new Uint8Array(imageBuffer)], { type: 'image/jpeg' }), 'image.jpg');
    form.append('api_user', apiKey);
    form.append('api_secret', apiSecret);
    form.append('models', 'genai');

    // Call Sightengine API
    const response = await axios.post('https://api.sightengine.com/1.0/check.json', form, {
      timeout: 30000 // 30 second timeout
    });

    data = response.data;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      // Preserve timeouts as timeouts: callers report them as an
      // inconclusive image check, not as a generic failure or a verdict.
      if (error.code === 'ECONNABORTED' || /timeout/i.test(error.message)) {
        throw new Error('Image analysis timed out');
      }

      const status = error.response?.status;
      
      console.error('Sightengine API error:', {
        status: status,
        data: error.response?.data,
        message: error.message
      });
      
      if (status === 429) {
        throw new Error('Rate limit exceeded. Please try again later.');
      } else if (status === 401) {
        throw new Error('Invalid API credentials');
      } else if (status && status >= 500) {
        throw new Error('Service temporarily unavailable');
      }
    }
    
    throw new Error('Failed to analyze image. Please try again.');
  }

  // Validation runs outside the request try/catch on purpose: a malformed
  // or error response throws here and surfaces to the caller as an
  // inconclusive image check, never as a LOW verdict. The failure is
  // logged (message only, no payload) so provider-side malformed
  // responses are visible to operators, not just to users.
  try {
    const verdict = interpretSightengineResult(data);
    return {
      ...verdict,
      raw_response: data
    };
  } catch (error) {
    console.error('Sightengine response validation failed:', error instanceof Error ? error.message : 'unknown-error');
    throw error;
  }
}

// Cache rows are namespaced by validation version: entries written before
// response validation existed (PR #465) may hold verdicts derived from
// non-success or incomplete Sightengine responses and must never be
// served. Namespacing the key makes those rows unreachable. Bumped to v3
// when validation switched to the real genai response shape
// (type.ai_generated): any verdict derived under the wrong-shape
// validation must never be served either.
const IMAGE_CACHE_KEY_VERSION = 'sightengine-v3';

function imageCacheKey(imageHash: string): string {
  return `${IMAGE_CACHE_KEY_VERSION}:${imageHash}`;
}

export async function checkImageCache(imageHash: string): Promise<{
  found: boolean;
  score?: number;
  risk_level?: 'HIGH' | 'MEDIUM' | 'LOW';
  api_source?: string;
}> {
  try {
    const { data, error } = await supabase
      .from('check_cache')
      .select('score, risk_level, api_source')
      .eq('check_type', 'image')
      .eq('content_hash', imageCacheKey(imageHash))
      .gt('expires_at', new Date().toISOString())
      .single();

    if (error || !data) {
      return { found: false };
    }

    return {
      found: true,
      score: data.score,
      risk_level: data.risk_level,
      api_source: data.api_source
    };
  } catch (error) {
    console.error('Cache check error:', error);
    return { found: false };
  }
}

export async function saveImageCache(
  imageHash: string,
  score: number,
  riskLevel: 'HIGH' | 'MEDIUM' | 'LOW',
  apiSource: string
): Promise<void> {
  try {
    // supabase-js reports write failures in the result, never by
    // throwing, so the catch below alone would silently drop them.
    const { error } = await supabase.from('check_cache').insert({
      check_type: 'image',
      content_hash: imageCacheKey(imageHash),
      score,
      risk_level: riskLevel,
      api_source: apiSource,
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() // 30 days
    });
    if (error) {
      console.error('Cache save error:', error);
    }
  } catch (error) {
    console.error('Cache save error:', error);
    // Don't throw - cache failure shouldn't break the main flow
  }
}