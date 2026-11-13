# Sourced by script/install and script/install-remote. Needs $repo.
#
# template_status <installed copy> <repo template>: how an installed role
# template relates to the one in the repo.
#   same   identical
#   older  identical to an earlier committed version of it: never edited
#          since it was installed, so it can be replaced
#   own    anything else: the user's own version, left alone
# Outside a git checkout there is no history to compare with, and whatever
# differs is `own`.
template_status() {
  if cmp -s "$1" "$2"; then
    echo same
    return
  fi
  _rel="templates/$(basename "$2")"
  for _rev in $(git -C "$repo" log --format=%H -- "$_rel" 2> /dev/null); do
    if git -C "$repo" show "$_rev:$_rel" 2> /dev/null | cmp -s - "$1"; then
      echo older
      return
    fi
  done
  echo own
}
