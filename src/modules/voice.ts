import { languageOrFallback, type Language } from './languages.js';

export type VoiceIntent = 'continue' | 'opt_out' | 'goodbye' | 'unknown';
export type VoiceProvider = 'mock' | 'groq-cloud';

export interface VoiceMetrics {
  simulated: boolean;
  turnDurationMs: number;
  sttFinalizationMs?: number;
  llmFirstTokenMs?: number;
  llmCompletionMs?: number;
  ttsFirstAudioMs?: number;
  endToEndFirstAudioMs?: number;
  cancellationMs?: number;
}

export interface VoiceEvent {
  type:
    | 'partial_transcript'
    | 'final_transcript'
    | 'response_chunk'
    | 'tts_chunk'
    | 'cancelled'
    | 'completed';
  turnId: string;
  text?: string;
  audioBase64?: string;
  language?: Language;
  provider?: VoiceProvider;
  latencyMs?: number;
  metrics?: VoiceMetrics;
  errorCode?: string;
}

export interface VoiceCopy {
  greeting: string;
  followUp: string;
  optOut: string;
  goodbye: string;
}

export const copy: Record<Language, VoiceCopy> = {
  'en-IN': {
    greeting: 'Hi, is this {name}? I am calling about your recent enquiry. Is now a good time?',
    followUp: 'Thanks. I can share a short update. Would you like to hear it?',
    optOut: 'Understood. I will add this number to the do-not-call list.',
    goodbye: 'Thank you. Goodbye.',
  },
  'hi-IN': {
    greeting:
      'नमस्ते, क्या मेरी बात {name} से हो रही है? मैं आपकी हाल की पूछताछ के बारे में कॉल कर रहा हूँ। क्या अभी बात करने का सही समय है?',
    followUp: 'धन्यवाद। मैं एक छोटा सा अपडेट साझा कर सकता हूँ। क्या आप सुनना चाहेंगे?',
    optOut: 'समझ गया। मैं इस नंबर को दोबारा कॉल न करने की सूची में जोड़ दूँगा।',
    goodbye: 'धन्यवाद। नमस्ते।',
  },
  'bn-IN': {
    greeting:
      'নমস্কার, আমি কি {name}-এর সঙ্গে কথা বলছি? আপনার সাম্প্রতিক অনুসন্ধান সম্পর্কে ফোন করেছি। এখন কি কথা বলা যাবে?',
    followUp: 'ধন্যবাদ। আমি একটি ছোট আপডেট জানাতে পারি। আপনি কি শুনতে চান?',
    optOut: 'বুঝেছি। এই নম্বরটি আর ফোন না করার তালিকায় যোগ করছি।',
    goodbye: 'ধন্যবাদ। বিদায়।',
  },
  'ta-IN': {
    greeting: 'வணக்கம், நான் {name}-ஆ? உங்கள் சமீபத்திய விசாரணை பற்றி அழைத்தேன். இப்போது பேசலாமா?',
    followUp: 'நன்றி. ஒரு சிறிய தகவலைப் பகிரலாம். கேட்க விரும்புகிறீர்களா?',
    optOut: 'புரிந்தது. இந்த எண்ணை மீண்டும் அழைக்க வேண்டாம் என்ற பட்டியலில் சேர்க்கிறேன்.',
    goodbye: 'நன்றி. வணக்கம்.',
  },
  'te-IN': {
    greeting: 'నమస్కారం, నేను {name} గారితో మాట్లాడుతున్నానా? మీ ఇటీవలి విచారణ గురించి కాల్ చేశాను. ఇప్పుడు మాట్లాడవచ్చా?',
    followUp: 'ధన్యవాదాలు. ఒక చిన్న సమాచారం చెబుతాను. వినాలనుకుంటున్నారా?',
    optOut: 'అర్థమైంది. ఈ నంబర్‌కు మళ్లీ కాల్ చేయకూడని జాబితాలో చేర్చుతాను.',
    goodbye: 'ధన్యవాదాలు. నమస్కారం.',
  },
  'mr-IN': {
    greeting:
      'नमस्कार, मी {name} यांच्याशी बोलत आहे का? तुमच्या अलीकडील चौकशीबद्दल फोन केला आहे. आता बोलणे योग्य आहे का?',
    followUp: 'धन्यवाद. मी एक छोटा अपडेट देऊ शकतो. ऐकायला आवडेल का?',
    optOut: 'समजले. हा नंबर पुन्हा कॉल करू नये अशा यादीत जोडतो.',
    goodbye: 'धन्यवाद. नमस्कार.',
  },
};

// Keep the demo copy UTF-8 even when a legacy checkout contains mojibake literals.
copy['hi-IN'] = {
  greeting:
    '\u0928\u092e\u0938\u094d\u0924\u0947, \u0915\u094d\u092f\u093e \u092e\u0947\u0930\u0940 \u092c\u093e\u0924 {name} \u0938\u0947 \u0939\u094b \u0930\u0939\u0940 \u0939\u0948? \u0915\u094d\u092f\u093e \u0905\u092d\u0940 \u092c\u093e\u0924 \u0915\u0930\u0928\u093e \u0938\u0939\u0940 \u0930\u0939\u0947\u0917\u093e?',
  followUp:
    '\u0927\u0928\u094d\u092f\u0935\u093e\u0926\u0964 \u092e\u0948\u0902 \u090f\u0915 \u091b\u094b\u091f\u093e \u0938\u093e \u0905\u092a\u0921\u0947\u091f \u0938\u093e\u091d\u093e \u0915\u0930 \u0938\u0915\u0924\u093e \u0939\u0942\u0901\u0964',
  optOut:
    '\u0938\u092e\u091d \u0917\u092f\u093e\u0964 \u092e\u0948\u0902 \u0907\u0938 \u0928\u0902\u092c\u0930 \u0915\u094b \u0926\u094b\u092c\u093e\u0930\u093e \u0915\u0949\u0932 \u0928 \u0915\u0930\u0928\u0947 \u0915\u0940 \u0938\u0942\u091a\u0940 \u092e\u0947\u0902 \u091c\u094b\u0921\u093c \u0926\u0942\u0901\u0917\u093e\u0964',
  goodbye:
    '\u0927\u0928\u094d\u092f\u0935\u093e\u0926\u0964 \u0928\u092e\u0938\u094d\u0924\u0947\u0964',
};
copy['te-IN'] = {
  greeting:
    '\u0c28\u0c2e\u0c38\u0c4d\u0c15\u0c3e\u0c30\u0c02, \u0c28\u0c47\u0c28\u0c41 {name} \u0c17\u0c3e\u0c30\u0c3f\u0c24\u0c4b \u0c2e\u0c3e\u0c1f\u0c4d\u0c32\u0c3e\u0c21\u0c41\u0c24\u0c41\u0c28\u0c4d\u0c28\u0c3e\u0c28\u0c3e? \u0c07\u0c2a\u0c4d\u0c2a\u0c41\u0c21\u0c41 \u0c2e\u0c3e\u0c1f\u0c4d\u0c32\u0c3e\u0c21\u0c35\u0c1a\u0c4d\u0c1a\u0c3e?',
  followUp:
    '\u0c27\u0c28\u0c4d\u0c2f\u0c35\u0c3e\u0c26\u0c3e\u0c32\u0c41. \u0c12\u0c15 \u0c1a\u0c3f\u0c28\u0c4d\u0c28 \u0c38\u0c2e\u0c3e\u0c1a\u0c3e\u0c30\u0c02 \u0c1a\u0c46\u0c2c\u0c41\u0c24\u0c3e\u0c28\u0c41.',
  optOut:
    '\u0c05\u0c30\u0c4d\u0c25\u0c2e\u0c48\u0c02\u0c26\u0c3f. \u0c08 \u0c28\u0c02\u0c2c\u0c30\u0c4d\u200c\u0c15\u0c41 \u0c2e\u0c33\u0c4d\u0c33\u0c40 \u0c15\u0c3e\u0c32\u0c4d \u0c1a\u0c47\u0c2f\u0c2e\u0c28\u0c3f \u0c1c\u0c3e\u0c2c\u0c3f\u0c24\u0c3e\u0c32\u0c4b \u0c1a\u0c47\u0c30\u0c4d\u0c1a\u0c41\u0c24\u0c3e\u0c28\u0c41.',
  goodbye:
    '\u0c27\u0c28\u0c4d\u0c2f\u0c35\u0c3e\u0c26\u0c3e\u0c32\u0c41. \u0c28\u0c2e\u0c38\u0c4d\u0c15\u0c3e\u0c30\u0c02.',
};
copy['bn-IN'] = {
  greeting:
    '\u09a8\u09ae\u09b8\u09cd\u0995\u09be\u09b0, \u0986\u09ae\u09bf {name}-\u098f\u09b0 \u09b8\u0999\u09cd\u0997\u09c7 \u0995\u09a5\u09be \u09ac\u09b2\u099b\u09bf\u0964 \u098f\u0996\u09a8 \u0995\u09a5\u09be \u09ac\u09b2\u09be \u09af\u09be\u09ac\u09c7?',
  followUp:
    '\u09a7\u09a8\u09cd\u09af\u09ac\u09be\u09a6\u0964 \u0986\u09ae\u09bf \u098f\u0995\u099f\u09bf \u099b\u09cb\u099f \u0986\u09aa\u09a1\u09c7\u099f \u09a6\u09bf\u09a4\u09c7 \u09aa\u09be\u09b0\u09bf\u0964',
  optOut:
    '\u09ac\u09c1\u099d\u09a4\u09c7 \u09aa\u09c7\u09b0\u09c7\u099b\u09bf\u0964 \u0986\u09ae\u09bf \u0986\u09b0 \u098f\u0987 \u09a8\u09ae\u09cd\u09ac\u09b0\u09c7 \u0995\u09b2 \u0995\u09b0\u09ac \u09a8\u09be\u0964',
  goodbye:
    '\u09a7\u09a8\u09cd\u09af\u09ac\u09be\u09a6\u0964 \u09ac\u09bf\u09a6\u09be\u09af\u09bc\u0964',
};

export function selectGreeting(
  name: string,
  preferred: string | null | undefined,
  campaignDefault: Language,
) {
  const selected = languageOrFallback(preferred, campaignDefault);
  return { ...selected, text: copy[selected.language].greeting.replace('{name}', name) };
}

export function intentFromMockText(text: string): VoiceIntent {
  const lower = text.toLowerCase();
  if (
    /(?:\u0915\u0949\u0932|\u092b\u094b\u0928).*(?:\u092e\u0924|\u0928\u0939\u0940\u0902)|(?:\u092e\u0924|\u0928\u0939\u0940\u0902).*(?:\u0915\u0949\u0932|\u092b\u094b\u0928)/u.test(
      lower,
    )
  )
    return 'opt_out';
  if (
    /(?:\u0c15\u0c3e\u0c32\u0c4d|\u0c2b\u0c4b\u0c28).*(?:\u0c35\u0c26\u0c4d\u0c26\u0c41|\u0c1a\u0c47\u0c2f\u0c15\u0c02\u0c21\u0c3f)/u.test(
      lower,
    )
  )
    return 'opt_out';
  if (
    /(do not call|don't call|remove me|stop calling|call me no more|मुझे दोबारा फोन मत करना|कॉल मत करना|మళ్లీ కాల్ చేయకండి|కాల్ చేయకండి)/i.test(
      lower,
    )
  )
    return 'opt_out';
  if (/(bye|goodbye|धन्यवाद|नमस्ते|বিদায়|வணக்கம்|వీడ్కోలు)/i.test(lower)) return 'goodbye';
  if (text.trim()) return 'continue';
  return 'unknown';
}

export async function applyMockIntent(input: {
  phoneNumber: string;
  text: string;
  onOptOut: (phoneNumber: string) => Promise<void>;
}): Promise<VoiceIntent> {
  const intent = intentFromMockText(input.text);
  if (intent === 'opt_out') await input.onOptOut(input.phoneNumber);
  return intent;
}

export async function* mockConversation(input: {
  name: string;
  preferredLanguage?: string;
  defaultLanguage: Language;
  userText?: string;
  signal?: AbortSignal;
  turnId?: string;
}): AsyncGenerator<VoiceEvent> {
  const started = performance.now();
  const turnId = input.turnId ?? '1';
  const greeting = selectGreeting(input.name, input.preferredLanguage, input.defaultLanguage);
  const emit = (event: VoiceEvent): VoiceEvent => ({
    ...event,
    provider: 'mock',
    language: greeting.language,
  });
  const cancelled = (): VoiceEvent =>
    emit({
      type: 'cancelled',
      turnId,
      latencyMs: Math.round(performance.now() - started),
      metrics: {
        simulated: true,
        turnDurationMs: Math.round(performance.now() - started),
        cancellationMs: Math.round(performance.now() - started),
      },
    });
  if (input.signal?.aborted) {
    yield cancelled();
    return;
  }
  yield emit({
    type: 'response_chunk',
    turnId,
    text: greeting.text,
    latencyMs: Math.round(performance.now() - started),
  });
  yield emit({
    type: 'tts_chunk',
    turnId,
    text: greeting.text,
    latencyMs: Math.round(performance.now() - started),
  });
  if (input.signal?.aborted) {
    yield cancelled();
    return;
  }
  if (input.userText) {
    yield emit({
      type: 'partial_transcript',
      turnId,
      text: input.userText.slice(0, Math.max(1, Math.floor(input.userText.length / 2))),
      latencyMs: Math.round(performance.now() - started),
    });
    yield emit({
      type: 'final_transcript',
      turnId,
      text: input.userText,
      latencyMs: Math.round(performance.now() - started),
    });
  }
  const intent = intentFromMockText(input.userText ?? 'yes');
  const response =
    intent === 'opt_out'
      ? copy[greeting.language].optOut
      : intent === 'goodbye'
        ? copy[greeting.language].goodbye
        : copy[greeting.language].followUp;
  yield emit({
    type: 'response_chunk',
    turnId,
    text: response,
    latencyMs: Math.round(performance.now() - started),
  });
  if (input.signal?.aborted) {
    yield cancelled();
    return;
  }
  yield emit({
    type: 'tts_chunk',
    turnId,
    text: response,
    latencyMs: Math.round(performance.now() - started),
  });
  const duration = Math.round(performance.now() - started);
  yield emit({
    type: 'completed',
    turnId,
    latencyMs: duration,
    metrics: { simulated: true, turnDurationMs: duration, endToEndFirstAudioMs: duration },
  });
}
