export function oplFamilyOwner(env = process.env) {
  return env.OPL_FAMILY_OWNER || env.GITHUB_REPOSITORY_OWNER || 'gaofeng21cn';
}
