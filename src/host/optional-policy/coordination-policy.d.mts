export const COLLABORATION_STATE_LABELS:Readonly<Record<string,string>>;
export function formatFollowupContact(facts:{purpose:string;text:string}):string;
export function collaborationPresentation(facts:{purpose:string;state:string;pendingQuestions:number}):{stateLabel:string;destinationLabel:string;remainingResponsibility:string};

export function formatClarificationAnswer(facts:{questionId:string;question:string;answer:string;execution?:{state:string;assignmentId?:string};task?:{taskId:string;purpose:string;scope:string;summary:string;nextStep:string}}):string;

export function formatClarificationDispatch(facts:{text:string;questionId:string;question:string;answer:string}):string;
