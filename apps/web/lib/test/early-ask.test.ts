import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { STARTERS, stateBanner } from '../agent/prompt.ts';
import {
  CITY_ASK,
  CITY_ASK_EN,
  cityInMessage,
  canonicalCity,
  cityFromAnswer,
  earlyCityAsk,
  EARLY_LOCATION_ASK,
  EARLY_LOCATION_ASK_EN,
  earlyLocationAsk,
  isCityQuestion,
  mentionsPostalCode,
  rememberCity,
} from '../agent/early-ask.ts';

const first = (text: string) => earlyLocationAsk({ hasLocation: false, firstMessage: true, text });

describe('earlyLocationAsk', () => {
  it('asks in-process on the first message when there is no location and no postal code', () => {
    // The QA path: a guest taps a starter and waited 40s for this question.
    for (const s of STARTERS) assert.equal(first(s), EARLY_LOCATION_ASK, s);
  });

  it('names Día and a postal code, in both languages, and does not ask which supermarket', () => {
    assert.equal(EARLY_LOCATION_ASK, 'Para buscar precios reales en Día necesito tu **código postal**. ¿Cuál es?');
    assert.equal(
      EARLY_LOCATION_ASK_EN,
      'To look up real prices at Día I need your **postcode**. What is it?',
    );
    assert.equal(earlyLocationAsk({ hasLocation: false, firstMessage: true, text: 'leche', lang: 'es' }), EARLY_LOCATION_ASK);
    assert.equal(earlyLocationAsk({ hasLocation: false, firstMessage: true, text: 'leche', lang: 'en' }), EARLY_LOCATION_ASK_EN);
    for (const line of [EARLY_LOCATION_ASK, EARLY_LOCATION_ASK_EN]) {
      assert.equal(/Jumbo|Disco|Carrefour/i.test(line), false, line);
    }
  });

  it('leaves a postal code, a known location, and a follow-up to the model', () => {
    // "no sé" after the question deserves a model that can help, not the same
    // question again. A code or a store already on the turn is the model's too.
    assert.equal(first('Compará leche en Día, CP 1414'), null);
    assert.equal(earlyLocationAsk({ hasLocation: true, firstMessage: true, text: 'leche' }), null);
    assert.equal(earlyLocationAsk({ hasLocation: false, firstMessage: false, text: 'no sé' }), null);
  });

  it('recognises a postal code and does not treat a price or a quantity as one', () => {
    for (const t of ['1414', 'CP 1414, Día', 'cp1414', 'estoy en 1414 palermo', 'C1414ABC', 'mi cpa es c1414abc']) {
      assert.equal(mentionsPostalCode(t), true, t);
    }
    for (const t of ['por menos de $10.000', 'con $10000', 'leche de 1 litro', '12 huevos', 'arroz 500g']) {
      assert.equal(mentionsPostalCode(t), false, t);
    }
  });
});

describe('earlyCityAsk', () => {
  it('asks after a postal code and before a location, and stores only that answer', () => {
    assert.equal(CITY_ASK, '¿En qué ciudad o localidad está ese código postal?');
    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: false, knownPostal: true }), CITY_ASK);
    assert.equal(earlyCityAsk({ hasLocation: true, hasCity: false, knownPostal: true }), null);
    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: false, knownPostal: false }), null);
    assert.equal(cityFromAnswer('Palermo'), 'Palermo');
    assert.equal(cityFromAnswer('leche, pan'), null);
    const state: { city?: string; getCity: () => string | undefined; setCity: (city: string) => void } = {
      getCity: () => state.city,
      setCity: (city) => {
        state.city = city;
      },
    };
    rememberCity(state, [{ role: 'assistant', content: [{ type: 'text', text: 'hola' }] }], 'Palermo');
    assert.equal(state.city, undefined);
    assert.equal(isCityQuestion(CITY_ASK), true);
    rememberCity(state, [{ role: 'assistant', content: [{ type: 'text', text: CITY_ASK }] }], 'Villa Crespo');
    assert.equal(state.city, 'Villa Crespo');
  });

  it('stores CABA as Ciudad de Buenos Aires and leaves any other city', () => {
    for (const text of ['caba', 'CABA', 'C.A.B.A.', ' ciudad  de buenos aires ', 'Ciudad de Buenos Aíres']) {
      assert.equal(canonicalCity(text), 'Ciudad de Buenos Aires', text);
      assert.equal(cityFromAnswer(text), 'Ciudad de Buenos Aires', text);
    }
    assert.equal(cityFromAnswer('Rosario'), 'Rosario');
    assert.equal(canonicalCity('  Rosario  '), 'Rosario');
    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: true, knownPostal: true }), null);
    const state: { city?: string; getCity: () => string | undefined; setCity: (city: string) => void } = {
      getCity: () => state.city,
      setCity: (city) => {
        state.city = city;
      },
    };
    rememberCity(state, [{ role: 'assistant', content: [{ type: 'text', text: CITY_ASK }] }], 'caba');
    assert.equal(state.city, 'Ciudad de Buenos Aires');
  });

  it('stores the first locality when the snapshot says the city question went out and the transcript is empty', () => {
    const prior = ['CP 1425. Quiero leche, pan lactal y manteca.'];
    const box = (asked: boolean) => {
      const state: {
        city?: string;
        getCity: () => string | undefined;
        setCity: (city: string) => void;
        getCityAsked: () => boolean;
      } = {
        getCity: () => state.city,
        setCity: (city) => {
          state.city = city;
        },
        getCityAsked: () => asked,
      };
      return state;
    };

    const kept = box(true);
    rememberCity(kept, [], 'Villa Crespo', prior);
    assert.equal(kept.city, 'Villa Crespo');

    const missed = box(false);
    rememberCity(missed, [], 'Villa Crespo', prior);
    assert.equal(missed.city, undefined);

    const list = box(true);
    rememberCity(list, [], 'leche, pan', prior);
    assert.equal(list.city, undefined);

    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: true, knownPostal: true }), null);
  });

  it('stores the CABA alias on the first reply when the transcript and pending postal are gone', () => {
    for (const text of ['caba', 'CABA', 'C.A.B.A.', 'ciudad de buenos aires']) {
      const state: { city?: string; getCity: () => string | undefined; setCity: (city: string) => void } = {
        getCity: () => state.city,
        setCity: (city) => {
          state.city = city;
        },
      };
      rememberCity(state, [], text, ['1414']);
      assert.equal(state.city, 'Ciudad de Buenos Aires', text);
      assert.equal(canonicalCity(text), 'Ciudad de Buenos Aires', text);
    }
  });

  it('stores caba after a model-worded city question when a postal code is pending', () => {
    const state: {
      city?: string;
      postal?: string;
      getCity: () => string | undefined;
      setCity: (city: string) => void;
      getPendingPostal: () => string | undefined;
    } = {
      postal: '1425',
      getCity: () => state.city,
      setCity: (city) => {
        state.city = city;
      },
      getPendingPostal: () => state.postal,
    };
    rememberCity(
      state,
      [{ role: 'assistant', content: [{ type: 'text', text: '¿En qué ciudad estás para ubicar la sucursal?' }] }],
      'caba',
    );
    assert.equal(state.city, 'Ciudad de Buenos Aires');
    const list: typeof state = {
      postal: '1425',
      getCity: () => list.city,
      setCity: (city) => {
        list.city = city;
      },
      getPendingPostal: () => list.postal,
    };
    rememberCity(
      list,
      [{ role: 'assistant', content: [{ type: 'text', text: '¿En qué ciudad estás para ubicar la sucursal?' }] }],
      'leche, pan',
    );
    assert.equal(list.city, undefined);
  });

  it('names a known city and pending postal code before a retailer is set', () => {
    assert.equal(stateBanner({}), '[session: no supermarket or postal code set yet]');
    assert.equal(
      stateBanner({ postalCode: '1425', city: 'Ciudad de Buenos Aires' }),
      '[session: no supermarket or postal code set yet, CP 1425, city Ciudad de Buenos Aires]',
    );
    assert.equal(
      stateBanner({ retailer: 'dia', postalCode: '1425', city: 'Rosario' }),
      '[session: dia, CP 1425, Rosario, cart empty]',
    );
  });
});

describe('a city named inside a longer message', () => {
  const city = (text: string) => cityInMessage(text);

  it('finds CABA next to a postal code and a request', () => {
    assert.equal(city('CP 1425, CABA. ¿Cuánto sale el aceite?'), 'Ciudad de Buenos Aires');
  });

  it('finds Capital Federal', () => {
    assert.equal(city('vivo en Capital Federal, cp 1414'), 'Ciudad de Buenos Aires');
  });

  it('reads dots and accents', () => {
    assert.equal(city('C.A.B.A.'), 'Ciudad de Buenos Aires');
    assert.equal(city('Ciudad Autónoma de Buenos Aires'), 'Ciudad de Buenos Aires');
  });

  it('matches whole words only', () => {
    assert.equal(city('arroz y fideos'), null);
    assert.equal(city('cabaña'), null);
  });

  it('stores the city so the fixed question is not asked', () => {
    let stored: string | undefined;
    const state = { getCity: () => stored, setCity: (c: string) => { stored = c; } };
    rememberCity(state, [], 'CP 1425, CABA. ¿Cuánto sale el aceite?');
    assert.equal(stored, 'Ciudad de Buenos Aires');
    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: Boolean(stored), knownPostal: true }), null);
  });

  it('asks the city in the shopper language', () => {
    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: false, knownPostal: true, lang: 'en' }), CITY_ASK_EN);
    assert.equal(earlyCityAsk({ hasLocation: false, hasCity: false, knownPostal: true, lang: 'es' }), CITY_ASK);
  });
});
