// SQLite NOCASE folds ASCII only. Bind a literal substring pattern with explicit letter pairs.
export function namePattern(name){
 let pattern="*";
 for(const ch of name){
  if(/[её]/iu.test(ch))pattern+="[еЕёЁ]";
  else if(/[а-яa-z]/iu.test(ch))pattern+="["+ch.toLowerCase()+ch.toUpperCase()+"]";
  else if("*?[".includes(ch))pattern+="["+ch+"]";
  else pattern+=ch;
 }
 return pattern+"*";
}
