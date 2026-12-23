// Deletes old App Engine versions. Each release deploys as a version of its own
// so traffic can go back to the one before, and this keeps the last few. The
// deploy workflow runs it after each deploy.
//
// Versions without traffic don't keep an instance running, but the code they
// store counts toward a free 1 GB, and App Engine limits how many there are.
//
//   ACCESS_TOKEN   OAuth token that can list and delete versions
//   PROJECT        the App Engine project
//   DRY_RUN        set to anything to only report what would go

let api = 'https://appengine.googleapis.com/v1';
let keepNewest = 3;

// The pure part: which versions to delete, given all of them and the share of
// traffic each one gets. One with traffic always stays, however old it is.
export function findOld(versions, traffic, keep = keepNewest) {
  return [...versions]
    .sort((a, b) => Date.parse(b.createTime) - Date.parse(a.createTime))
    .slice(keep)
    .filter(version => !traffic[version.id]);
}

async function request(url, token, options = {}) {
  let response = await fetch(url, {
    ...options,
    'headers': { 'Authorization': `Bearer ${token}` },
    'signal': AbortSignal.timeout(30000)
  });

  if (!response.ok)
    throw new Error(`${options.method || 'GET'} ${url}: ${response.status} ${(await response.text()).slice(0, 200)}`);

  return response.json();
}

async function main() {
  let token = process.env.ACCESS_TOKEN;
  let service = `${api}/apps/${process.env.PROJECT}/services/default`;

  let traffic = (await request(service, token)).split?.allocations || {};

  if (!Object.keys(traffic).length)
    throw new Error('No version has traffic, so nothing is safe to delete');

  let versions = [];
  let pageToken = '';

  do {
    let page = await request(`${service}/versions?pageSize=100${pageToken ? `&pageToken=${pageToken}` : ''}`, token);
    versions.push(...(page.versions || []));
    pageToken = page.nextPageToken || '';
  } while (pageToken);

  let old = findOld(versions, traffic);

  console.info(`${versions.length} versions, with traffic on ${Object.keys(traffic).join(', ')}. ` +
    `Old: ${old.map(version => version.id).join(', ') || 'none'}.`);

  if (process.env.DRY_RUN)
    return;

  // The answer is an operation that finishes on its own
  for (let version of old)
    await request(`${service}/versions/${version.id}`, token, { 'method': 'DELETE' });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
