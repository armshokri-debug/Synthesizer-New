import { rolldown } from 'rolldown';

// Fetch one script per realm when hosting authenticates page requests.
for (const name of ['studio-worklet','studio-freeze-worker']) {
  const bundle = await rolldown({input:'src/engine/shared/'+name+'.mjs',platform:'browser'});
  try {
    await bundle.write({file:'public/shared-studio/'+name+'.bundle.mjs',format:'esm'});
  } finally { await bundle.close(); }
}
