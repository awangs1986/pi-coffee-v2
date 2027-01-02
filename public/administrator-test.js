// Syntax only. The Host checks the authenticated actor and the live Work turn.
// null is ordinary input. An empty string reserves malformed commands.
export function administratorTestDescription(text) {
  const input=text.trim();
  if(!/^\/administrator(?:\s|$)/i.test(input))return null;
  const description=/^\/administrator[ \t]+test\s+([\s\S]+)$/.exec(input)?.[1].trim()??'';
  if(description.startsWith('/')||description.startsWith('[已上传到工作目录的文件]'))return '';
  return description;
}
