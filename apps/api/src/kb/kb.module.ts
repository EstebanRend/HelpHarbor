import { Module } from "@nestjs/common";
import { TenantsModule } from "../tenants/tenants.module";
import { KbController } from "./kb.controller";
import { KbService } from "./kb.service";

@Module({
  imports: [TenantsModule],
  controllers: [KbController],
  providers: [KbService],
  exports: [KbService],
})
export class KbModule {}
