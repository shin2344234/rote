// Finds months for jobs and schools that have only years, by reading the other stored resumes.
import { keepMonths, readDate } from '../engine/text';
import { extractText } from '../parser/extract';
import { parseResumeText } from '../parser/parse';
import { getProfile, listResumes, saveProfile } from '../shared/db';
import { createLogger, errorData } from '../shared/log';
import type { EducationEntry, Profile, WorkEntry } from '../shared/types';

const log = createLogger('months');

type History = Pick<Profile, 'work' | 'education'>;

const yearOnly = (date: string) => Boolean(readDate(date).year) && !readDate(date).month;
const lacksMonths = (history: History) => [...history.work, ...history.education].some((entry) => yearOnly(entry.start) || yearOnly(entry.end));

export const mergeMonths = (fresh: History, saved: History): History => ({
  work: keepMonths<WorkEntry>(fresh.work, saved.work, (job) => job.company, (job) => job.title),
  education: keepMonths<EducationEntry>(fresh.education, saved.education, (school) => school.school, (school) => school.degree),
});

// A stored resume never changes under its id, so each one is read once per page.
const parsedResumes = new Map<string, History>();

// Newest resume first. One that can't be read is skipped.
export async function monthsFromResumes(history: History): Promise<History & { from: string[] }> {
  let found: History = { work: history.work, education: history.education };
  const from: string[] = [];
  if (!lacksMonths(found)) return { ...found, from };
  for (const resume of (await listResumes()).sort((a, b) => b.addedAt - a.addedAt)) {
    try {
      let parsed = parsedResumes.get(resume.id);
      if (!parsed) {
        const { text, warnings } = await extractText(resume.name, resume.bytes);
        parsed = parseResumeText(text, warnings).profile;
        parsedResumes.set(resume.id, parsed);
      }
      const next = mergeMonths(found, parsed);
      if (JSON.stringify(next) !== JSON.stringify(found)) from.push(resume.name);
      found = next;
    } catch (error) {
      log.warn('unreadable', errorData(error));
    }
  }
  log.info('searched', { resumesUsed: from.length, stillMissing: lacksMonths(found) });
  return { ...found, from };
}

// Saves what it finds, so the profile page shows the dates that go onto forms.
export async function completeProfileMonths(profileId?: string): Promise<string[]> {
  const found = await monthsFromResumes(await getProfile(profileId));
  if (!found.from.length) return [];
  // Read again, since the options page may have saved while the resumes were being read.
  const profile = await getProfile(profileId);
  await saveProfile({ ...profile, ...mergeMonths(profile, found) }, profileId);
  return found.from;
}
