#!/usr/bin/env bash
# agda search index ci
set -euo pipefail

# name repo, each with a recipe in build
LIBRARIES="
stdlib agda/agda-stdlib
cubical agda/cubical
TypeTopology martinescardo/TypeTopology
categories agda/agda-categories
unimath UniMath/agda-unimath
En DesyncTheThird/agda-En
"
# course libraries in teaching/*/*/_agda/*.agda-lib
SITE=vikraman/site
SITE_URL=https://vikraman.org
TAG=${TAG:-agda-index}

notes() { gh release view "$TAG" --json body -q .body 2>/dev/null || true; }

# libs and the matrix to rebuild
plan() {
  local notes entries=() name repo lib dir checkout all
  notes=$(notes)
  # name repo sha [site dir]
  add() {
    local stamp="$1 $3 agda $AGDA_VERSION ghc $GHC_VERSION indexer $INDEXER" build=false
    # stamps hide in comments in the release notes
    if [ "${FORCE:-}" = true ] || ! grep -qxF "<!-- stamp: $stamp -->" <<< "$notes"; then build=true; fi
    entries+=("$(jq -cn --arg name "$1" --arg sha "$3" --arg path "${4:-}" \
      --arg stamp "$stamp" --argjson build "$build" '$ARGS.named')")
  }
  while read -r name repo; do
    [ -n "$name" ] || continue
    add "$name" "$repo" "$(git ls-remote "https://github.com/$repo" HEAD | cut -f1)"
  done <<< "$LIBRARIES"
  checkout=$(mktemp -d)
  git clone --quiet --filter=blob:none --no-checkout "https://github.com/$SITE" "$checkout"
  while read -r lib; do
    name=$(git -C "$checkout" show "HEAD:$lib" | sed -n 's/^name:[[:space:]]*//p' | tr -d '[:space:]')
    [ -n "$name" ] || continue
    dir=$(dirname "$lib")
    add "$name" "$SITE" "$(git -C "$checkout" log -1 --format=%H -- "$dir")" "$dir"
  done < <(git -C "$checkout" ls-tree -r --name-only HEAD | grep -E '^teaching/.+/_agda/[^/]+\.agda-lib$' || true)
  all=$(printf '%s\n' "${entries[@]}" | jq -cs .)
  echo "libs=$all"
  echo "matrix=$(jq -c 'map(select(.build))' <<< "$all")"
}

# dir repo [ref], fetched into a dir that may hold _build
clone() {
  git init --quiet "$1"
  git -C "$1" remote add origin "https://github.com/$2"
  git -C "$1" fetch --quiet --filter=blob:none origin "${3:-HEAD}"
  git -C "$1" checkout --quiet FETCH_HEAD
}

# writes <name>.ndjson.gz
build() {
  local name=$1 sha=$2 path=${3:-} out repo src ver tag
  out="$PWD/$name.ndjson"
  idx() {
    "${AGDA_INDEX_BIN:-$HOME/agda-index-bin/agda-index}" +RTS -M14G -RTS --index \
      --index-lib="$name" --index-build="${INDEX_BUILD:-local}" --index-commit="$sha" \
      --index-out="$out" "$@"
  }
  if [ -n "$path" ]; then
    # course offering, linked to its rendered lectures
    git clone --quiet --filter=blob:none --no-checkout "https://github.com/$SITE" site
    git -C site sparse-checkout set "$path"
    GIT_LFS_SKIP_SMUDGE=1 git -C site checkout --quiet "$sha"
    cd "site/$path"
    idx --index-url="$SITE_URL/${path%/_agda}/lectures/" Everything.agda
  else
    repo=$(awk -v n="$name" '$1 == n { print $2 }' <<< "$LIBRARIES")
    [ -n "$repo" ] || { echo "no library $name"; exit 1; }
    src="https://github.com/$repo/blob/$sha"
    clone "$name" "$repo" "$sha"
    case $name in
      stdlib)
        cd stdlib
        # non-deprecated modules, as GenerateEverything picks them
        {
          echo '{-# OPTIONS --rewriting --guardedness --sized-types #-}'
          echo 'module Everything where'
          find src -name '*.agda' -o -name '*.lagda' | LC_ALL=C sort | while read -r f; do
            grep -qi deprecated < <(head -12 "$f") && continue
            m=${f#src/}; m=${m%.agda}; m=${m%.lagda}
            echo "import ${m//\//.}"
          done
        } > doc/Everything.agda
        cd doc
        idx --index-url=https://agda.github.io/agda-stdlib/master/ --index-source="$src/src/" Everything.agda
        ;;
      cubical)
        cd cubical
        ./generate-everything.sh > Cubical/Everything.agda
        idx --index-url=https://agda.github.io/cubical/ --index-source="$src/" Cubical/Everything.agda
        ;;
      TypeTopology)
        cd TypeTopology/source
        idx --index-url=https://martinescardo.github.io/TypeTopology/ --index-source="$src/source/" AllModulesIndex.lagda
        ;;
      # against the newest patch release of the stdlib it depends on
      categories)
        ver=$(sed -n 's/^depend:.*standard-library-\([0-9][0-9.]*\).*/\1/p' categories/agda-categories.agda-lib)
        [ -n "$ver" ] || { echo "no stdlib version in agda-categories.agda-lib"; exit 1; }
        tag=$(git ls-remote --tags --refs https://github.com/agda/agda-stdlib "v$ver" "v$ver.*" |
          sed 's|.*refs/tags/||' | sort -V | tail -1)
        [ -n "$tag" ] || { echo "no stdlib release v$ver"; exit 1; }
        echo "stdlib $tag"
        clone stdlib agda/agda-stdlib "$tag"
        cd categories
        make Everything.agda
        idx --no-libraries -i . -i src -i ../stdlib/src --index-modules=Categories \
          --index-url=https://agda.github.io/agda-categories/ --index-source="$src/src/" Everything.agda
        ;;
      unimath)
        cd unimath
        make SKIPAGDA=1 src/everything.lagda.md
        idx --index-url=https://unimath.github.io/agda-unimath/ --index-source="$src/src/" src/everything.lagda.md
        ;;
      # against cubical master
      En)
        clone cubical agda/cubical
        printf '%s\n' "$PWD/cubical/cubical.agda-lib" "$PWD/En/agda-En.agda-lib" > En-libraries
        cd En
        .github/scripts/gen-everything.sh > En/Everything.agda
        idx --library-file=../En-libraries --index-modules=En \
          --index-url=https://cokernelpanic.com/agda-En/agda/ --index-source="$src/" En/Everything.agda
        ;;
      *)
        echo "no recipe for $name"; exit 1
        ;;
    esac
  fi
  test -s "$out"
  gzip -9f "$out"
}

# failed libraries keep their old entry
publish() {
  local failed old rows="" stamps="" name sha stamp meta count repo prev run
  failed=$(jq -r '.[] | select(.build) | .name' <<< "$LIBS" |
    while read -r n; do [ -s "$n.ndjson.gz" ] || echo "$n"; done | xargs)
  echo "failed=$failed" >> "$GITHUB_OUTPUT"
  compgen -G '*.ndjson.gz' > /dev/null || { echo "no library indexed"; exit 1; }
  old=$(notes)
  gh release view "$TAG" > /dev/null 2>&1 || gh release create "$TAG" --title "agda index" --notes "" --latest=false
  : > libraries.txt
  while IFS=$'\t' read -r name sha stamp; do
    if [ -s "$name.ndjson.gz" ]; then
      gh release upload "$TAG" "$name.ndjson.gz" --clobber
      read -r meta < <(gunzip -c "$name.ndjson.gz")
      count=$(jq '.meta.count' <<< "$meta")
      repo=$(jq -r '.meta.source // empty' <<< "$meta")
      repo=${repo%%/blob/*}
      rows+="| $name | [\`${sha:0:7}\`](${repo:-https://github.com/$SITE}/commit/$sha) | $count |"$'\n'
      stamps+="<!-- stamp: $stamp -->"$'\n'
      echo "$name" >> libraries.txt
    else
      rows+="$(grep "^| $name |" <<< "$old" || true)"$'\n'
      prev=$(grep "^<!-- stamp: $name " <<< "$old" || true)
      stamps+="$prev"$'\n'
      # never indexed
      [ -z "$prev" ] || echo "$name" >> libraries.txt
    fi
  done < <(jq -r '.[] | [.name, .sha, .stamp] | @tsv' <<< "$LIBS")
  # the bot loads these
  gh release upload "$TAG" libraries.txt --clobber
  run="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
  {
    echo "Search index of Agda libraries for donbot's \`agda\` command, one \`<library>.ndjson.gz\` each, listed in \`libraries.txt\`."
    echo
    echo "| library | commit | definitions |"
    echo "|---|---|---:|"
    printf '%s' "$rows" | grep -v '^$'
    echo
    echo "Agda $AGDA_VERSION · GHC $GHC_VERSION · built $(date -u +%F) by [run $GITHUB_RUN_ID]($run)${failed:+ · failed: $failed}"
    echo
    printf '%s' "$stamps" | grep -v '^$'
  } > notes.md
  gh release edit "$TAG" --notes-file notes.md
}

case ${1:-} in
  plan | publish) "$1" ;;
  build) shift; build "$@" ;;
  *) echo "usage: $0 plan | build <name> <sha> [site dir] | publish"; exit 1 ;;
esac
