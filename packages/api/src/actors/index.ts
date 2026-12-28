import { appStoreActor, githubActor, hackerNewsActor, playStoreActor, webSearchActor } from './apis';
import { leadsActor } from './leads';
import { linkedinActor } from './linkedin';
import { placesActor } from './places';
import { amazonActor, productsActor } from './shops';
import { referralsActor } from './referrals';
import type { Actor } from './types';
import { youtubeActor } from './youtube';

/** Actors are trusted code of this repository. To add one, write a module like places.ts and list it here. */
export const ACTORS = [leadsActor, linkedinActor, referralsActor, placesActor, youtubeActor, productsActor, amazonActor, appStoreActor, playStoreActor, webSearchActor, githubActor, hackerNewsActor] as unknown as readonly Actor[];

export const findActor = (name: string): Actor | undefined => ACTORS.find((a) => a.name === name);
