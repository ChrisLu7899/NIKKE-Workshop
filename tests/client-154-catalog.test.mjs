// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getNikkeAvatarUrl, getNikkeArtworkCandidates } from '../src/utils/nikkeAvatar.js';
import { getNikkeSkillIconUrls } from '../src/utils/nikkeSkillIcons.js';

const json = relative => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
// Expected identities and skill sprites come from public official role data,
// independently of the local catalogs and the material import implementation.
const fixture = json('./fixtures/client-154.8.6-catalog.json');
const artworkProof = json('../public/ui-assets/nikke/character-artwork/extracted-sources.json');
const objectProof = json('../public/ui-assets/nikke/objects/extracted-sources.json');
const digest = url => createHash('sha256')
  .update(readFileSync(new URL(`../public${url}`, import.meta.url))).digest('hex');

for (const character of fixture.characters) {
  test(`154.8.6 ${character.name}: local avatar, artwork and skills retain official identity`, () => {
    const rid = character.resourceId;
    const assetId = `c${String(rid).padStart(3, '0')}`;
    const avatar = getNikkeAvatarUrl({ resource_id: rid });
    assert.equal(avatar, `/ui-assets/nikke/character-avatars/${assetId}.png`);
    assert.match(digest(avatar), /^[a-f0-9]{64}$/);
    const art = getNikkeArtworkCandidates({ resource_id: rid }).find(c => c.id === 'default');
    assert.equal(art?.url, `/ui-assets/nikke/character-artwork/${assetId}.webp`);
    assert.equal(artworkProof.assets[assetId]?.sourceAssetId, `${assetId}_00`);
    assert.equal(digest(art.url), artworkProof.assets[assetId]?.outputSha256);
    const skills = getNikkeSkillIconUrls({ resource_id: rid });
    assert.equal(skills.length, 3);
    for (const skill of skills) {
      const delivered = objectProof.items.find(i => `/ui-assets/nikke/${i.file}` === skill.url);
      assert.equal(delivered?.sprite_name, character.skills[skill.key]);
      assert.equal(digest(skill.url), delivered?.source_png_sha256);
    }
  });
}

for (const costume of fixture.costumes) {
  test(`154.8.6 ${costume.name}: reviewed skin remains selectable without directory costume metadata`, () => {
    const assetId = `c${String(costume.resourceId).padStart(3, '0')}_${String(costume.index).padStart(2, '0')}`;
    const candidates = getNikkeArtworkCandidates({ resource_id: costume.resourceId, character_costume_list: [] });
    const skin = candidates.find(c => c.id === `skin-${costume.index}`);
    assert.equal(skin?.label, costume.name);
    assert.equal(skin?.url, `/ui-assets/nikke/character-artwork/${assetId}.webp`);
    assert.equal(artworkProof.assets[assetId]?.sourceAssetId, assetId);
    assert.equal(digest(skin.url), artworkProof.assets[assetId]?.outputSha256);
  });
}
