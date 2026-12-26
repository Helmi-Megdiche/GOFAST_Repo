import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Patch,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Operation } from "../http/operation.ts";
import { PROVISIONAL } from "../provisional.ts";
import { AutoDispatchPauses } from "./auto-dispatch-pause.ts";
import { DispatchReads, type FailedPickupQuery, type ParcelTab } from "./dispatch-reads.ts";
import {
  DriverProfileService,
  type DriverProfileChangeIn,
  type DriverProfileOut,
} from "./driver-profile.ts";
import {
  DispatchService,
  type AssignmentEndOut,
  type AssignmentIn,
  type AssignmentOut,
  type DeliveryValidationIn,
  type StaffAgentValidationOut,
  type UnassignQuery,
  type LossDeclarationIn,
  type LossDeclarationOut,
  type LossValidateIn,
  type ParcelMoveIn,
  type ParcelMoveOut,
  type ParcelHandBackIn,
  type PickupFeeDecidedOut,
  type PickupFeeDecisionIn,
  type ParcelReturnIn,
  type ParcelWeighingIn,
  type ParcelWeightOut,
  type RescheduleIn,
  type RescheduleOut,
} from "./dispatch.service.ts";

const limitOf = (limit: number | string | undefined): number =>
  Math.min(Math.max(Number(limit ?? PROVISIONAL.pageSize), 1), PROVISIONAL.maxPageSize);

/** The staff moves of 26a. The guard has already checked the role, the parameters and the body against the contract. */
@Controller("v1")
export class DispatchController {
  constructor(
    @Inject(DispatchService) private readonly dispatch: DispatchService,
    @Inject(DriverProfileService) private readonly profiles: DriverProfileService,
    @Inject(DispatchReads) private readonly reads: DispatchReads,
    @Inject(AutoDispatchPauses) private readonly pauses: AutoDispatchPauses,
  ) {}

  @Get("dispatch/queue")
  @Operation("listDispatchQueue")
  listDispatchQueue(
    @Req() req: FastifyRequest,
    @Query() query: { zone?: string; service?: string; cursor?: string; limit?: number | string },
  ) {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.reads.queue(req.actor!, {
      zone: query.zone,
      service: query.service,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("dispatch/pauses")
  @HttpCode(200)
  @Operation("pauseAutoDispatch")
  pauseAutoDispatch(@Req() req: FastifyRequest) {
    return this.pauses.pause(req.actor!);
  }

  @Delete("dispatch/pauses/:id")
  @HttpCode(204)
  @Operation("resumeAutoDispatch")
  resumeAutoDispatch(@Param("id") id: string, @Req() req: FastifyRequest) {
    return this.pauses.resume(req.actor!, id);
  }

  @Get("parcels")
  @Operation("listParcels")
  listParcels(
    @Req() req: FastifyRequest,
    @Query()
    query: {
      status?: string | string[];
      queue?: ParcelTab;
      q?: string;
      cursor?: string;
      limit?: number | string;
    },
  ) {
    return this.reads.parcels(req.actor!, {
      status: query.status === undefined ? undefined : [query.status].flat(),
      queue: query.queue,
      q: query.q,
      cursor: query.cursor,
      limit: limitOf(query.limit),
    });
  }

  @Get("parcels/:id")
  @Operation("getParcel")
  getParcel(@Param("id") id: string, @Req() req: FastifyRequest) {
    return this.reads.parcel(req.actor!, id);
  }

  @Post("parcels/:id/depot")
  @HttpCode(200)
  @Operation("receiveParcel")
  receiveParcel(
    @Param("id") id: string,
    @Body() body: ParcelMoveIn,
    @Req() req: FastifyRequest,
  ): Promise<ParcelMoveOut> {
    return this.dispatch.receive(req.actor!, id, body);
  }

  @Post("parcels/:id/weight")
  @HttpCode(200)
  @Operation("weighParcel")
  weighParcel(
    @Param("id") id: string,
    @Body() body: ParcelWeighingIn,
    @Req() req: FastifyRequest,
  ): Promise<ParcelWeightOut> {
    return this.dispatch.weigh(req.actor!, id, body);
  }

  @Post("parcels/:id/delivery-validation")
  @HttpCode(200)
  @Operation("validateDelivery")
  validateDelivery(
    @Param("id") id: string,
    @Body() body: DeliveryValidationIn,
    @Req() req: FastifyRequest,
  ): Promise<StaffAgentValidationOut> {
    return this.dispatch.validateDelivery(req.actor!, id, body);
  }

  @Get("dispatch/offers")
  @Operation("listDispatchOffers")
  listDispatchOffers(
    @Req() req: FastifyRequest,
    @Query() query: { cursor?: string; limit?: number | string },
  ) {
    return this.reads.offers(req.actor!, { cursor: query.cursor, limit: limitOf(query.limit) });
  }

  @Get("dispatch/choices")
  @Operation("listDispatchChoices")
  listDispatchChoices(@Query("order_id") orderId: string, @Req() req: FastifyRequest) {
    return this.reads.choices(req.actor!, orderId);
  }

  @Get("dispatch/map")
  @Operation("getDispatchMap")
  getDispatchMap(@Req() req: FastifyRequest) {
    return this.reads.map(req.actor!);
  }

  @Get("dispatch/zones")
  @Operation("listDispatchZones")
  listDispatchZones(@Req() req: FastifyRequest) {
    return this.reads.zones(req.actor!);
  }

  @Get("dispatch/drivers")
  @Operation("listDispatchDrivers")
  listDispatchDrivers(@Query("order_id") orderId: string, @Req() req: FastifyRequest) {
    return this.reads.drivers(req.actor!, orderId);
  }

  @Post("parcels/:id/loss-declarations")
  @Operation("declareLoss")
  async declareLoss(
    @Param("id") id: string,
    @Body() body: LossDeclarationIn,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<LossDeclarationOut> {
    const { declaration, created } = await this.dispatch.declareLoss(req.actor!, id, body);
    void reply.status(created ? 201 : 200);
    return declaration;
  }

  @Post("loss-declarations/:id/validate")
  @HttpCode(200)
  @Operation("validateLoss")
  validateLoss(
    @Param("id") id: string,
    @Body() body: LossValidateIn,
    @Req() req: FastifyRequest,
  ): Promise<LossDeclarationOut> {
    return this.dispatch.validateLoss(req.actor!, id, body);
  }

  @Post("parcels/:id/retry")
  @HttpCode(200)
  @Operation("retryParcel")
  retryParcel(
    @Param("id") id: string,
    @Body() body: ParcelMoveIn,
    @Req() req: FastifyRequest,
  ): Promise<ParcelMoveOut> {
    return this.dispatch.retry(req.actor!, id, body);
  }

  @Post("parcels/:id/found")
  @HttpCode(200)
  @Operation("foundParcel")
  foundParcel(
    @Param("id") id: string,
    @Body() body: ParcelMoveIn,
    @Req() req: FastifyRequest,
  ): Promise<ParcelMoveOut> {
    return this.dispatch.found(req.actor!, id, body);
  }

  @Post("parcels/:id/return")
  @HttpCode(200)
  @Operation("returnParcel")
  returnParcel(
    @Param("id") id: string,
    @Body() body: ParcelReturnIn,
    @Req() req: FastifyRequest,
  ): Promise<ParcelMoveOut> {
    return this.dispatch.returnParcel(req.actor!, id, body);
  }

  @Get("failed-pickups")
  @Operation("listFailedPickups")
  listFailedPickups(
    @Req() req: FastifyRequest,
    @Query() query: { fee: FailedPickupQuery["fee"]; cursor?: string; limit?: number | string },
  ) {
    const limit = Math.min(
      Math.max(Number(query.limit ?? PROVISIONAL.pageSize), 1),
      PROVISIONAL.maxPageSize,
    );
    return this.reads.failedPickups(req.actor!, {
      fee: query.fee,
      cursor: query.cursor,
      limit,
    });
  }

  @Post("failed-pickups/:id/fee")
  @HttpCode(200)
  @Operation("decidePickupFee")
  decidePickupFee(
    @Param("id") id: string,
    @Body() body: PickupFeeDecisionIn,
    @Req() req: FastifyRequest,
  ): Promise<PickupFeeDecidedOut> {
    return this.dispatch.decidePickupFee(req.actor!, id, body);
  }

  @Post("parcels/:id/hand-back")
  @HttpCode(200)
  @Operation("handBackParcel")
  handBackParcel(
    @Param("id") id: string,
    @Body() body: ParcelHandBackIn,
    @Req() req: FastifyRequest,
  ): Promise<ParcelMoveOut> {
    return this.dispatch.handBackParcel(req.actor!, id, body);
  }

  @Post("dispatch/assignments")
  @Operation("assignMission")
  assignMission(@Body() body: AssignmentIn, @Req() req: FastifyRequest): Promise<AssignmentOut> {
    return this.dispatch.assign(req.actor!, body);
  }

  @Delete("dispatch/assignments")
  @HttpCode(200)
  @Operation("unassignMission")
  unassignMission(
    @Query() query: UnassignQuery,
    @Req() req: FastifyRequest,
  ): Promise<AssignmentEndOut> {
    return this.dispatch.unassign(req.actor!, query);
  }

  @Post("orders/:id/reschedule")
  @HttpCode(200)
  @Operation("rescheduleOrder")
  rescheduleOrder(
    @Param("id") id: string,
    @Body() body: RescheduleIn,
    @Req() req: FastifyRequest,
  ): Promise<RescheduleOut> {
    return this.dispatch.reschedule(req.actor!, id, body);
  }

  @Get("drivers/:id/profile")
  @Operation("getDriverProfile")
  getDriverProfile(@Param("id") id: string, @Req() req: FastifyRequest): Promise<DriverProfileOut> {
    return this.profiles.get(req.actor!, id);
  }

  @Patch("drivers/:id/profile")
  @HttpCode(200)
  @Operation("updateDriverProfile")
  updateDriverProfile(
    @Param("id") id: string,
    @Body() body: DriverProfileChangeIn,
    @Req() req: FastifyRequest,
  ): Promise<DriverProfileOut> {
    return this.profiles.update(req.actor!, id, body);
  }
}
