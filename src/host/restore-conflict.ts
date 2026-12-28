/** Small wire vocabulary shared by Host and the dependency-free recovery kit.
 * Never turn a native exception, a path or arbitrary upstream text into a code. */
const conflicts=new Set([
 'restore_conflict','restore_service_unavailable','operation_active','operation_cancelled','invalid_identity',
 'invalid_operation','stale_revision','stale_approval','approval_required','plan_changed','plan_already_staged',
 'lock_identity_changed','unsafe_journal','journal_changed','publication_started','publication_preflight_required',
 'writers_active','writers_unknown','capture_busy','capture_revoked','resource_limit','unsafe_directory',
 'repository_busy','repository_unavailable','repository_unconfigured','repository_failed','backend_untrusted',
 'destination_changed','destination_unavailable','destination_capacity','recovery_verification_failed',
 'recovery_pins_unavailable','recovery_pin_busy','recovery_pin_changed','recovery_pin_invalid','recovery_pin_expired',
 'recovery_pin_capacity','recovery_pin_conflict','recovery_pin_vector_mismatch','recovery_pin_lease_expired',
 'checkpoint_unavailable','checkpoint_damaged','checkpoint_scope_mismatch','closure_incomplete','snapshot_incomplete',
 'source_missing','unsafe_source','incompatible_restore_filesystem','invalid_restore_target','original_path_not_owned',
 'configuration_target_changed','unknown_recovery_source','duplicate_recovery_source','unsafe_configuration',
 'registry_scope_mismatch','registry_changed','registry_authority_changed','workspace_material_mismatch',
 'project_missing','repository_account_changed','repository_downgrade','repository_registry','repository_origin',
 'native_adapter_unavailable','adapter_version_changed','native_home_changed','native_store_refused','native_store_changed',
 'native_row_conflict','native_row_changed','native_artifact_conflict','native_index_conflict','native_index_changed','native_target_conflict',
 'native_preflight_unavailable','native_merge_unknown','native_merge_unavailable','native_controller_lost',
 'native_binding_missing','native_graph_incomplete','unsafe_native_source','unsupported_native_graph','unsupported_native_schema',
 'external_native_resource','sqlite_home_unresolved','native_version_unqualified','shared_memory_conflict',
 'shared_native_identity_requires_group_publication','shared_scope_requires_group_restore','shared_resource_link',
 'unsafe_target','target_exists_missing_only','target_parent_changed','target_conflict','target_changed','stage_changed',
 'replacement_binding_changed','replacement_preimage_changed','replacement_target_changed','replacement_safety_changed',
 'replacement_safety_unavailable','replacement_safety_incomplete','replacement_safety_invalid'
]);

export type RestoreStage='request'|'plan'|'confirm';

export function restoreConflict(code:unknown,stage:RestoreStage){
 const safe=typeof code==='string'&&conflicts.has(code)?code:'restore_conflict';
 return {error:'Recovery refused: '+safe,code:safe,stage};
}

export function readRestoreConflict(command:string,text:string){
 let value:unknown;
 try{value=JSON.parse(text);}catch{return;}
 if(!value||typeof value!=='object'||!('code' in value)||!('stage' in value))return;
 const {code,stage}=value;
 if(typeof code!=='string'||!conflicts.has(code))return;
 if((command==='preview'&&(stage==='request'||stage==='plan'))||(command==='confirm'&&stage==='confirm'))return {code,stage};
}
